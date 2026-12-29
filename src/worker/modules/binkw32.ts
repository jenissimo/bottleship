/**
 * Bink Video Library (binkw32.dll)
 *
 * Decodes .BIK video files via the FFmpeg WASM video engine.
 * Falls back to stub (return 0) when the WASM module is unavailable.
 *
 * The HBINK struct handed to the guest follows the ABI of the binkw32.dll the title
 * ships (bink-struct.ts): RAD moved Frames/FrameNum/rects between SDK releases, and
 * the guest reads them at the offsets its own header declared. The layout is resolved
 * once per session from that DLL's version resource.
 *
 * Allocation is oversized (2048 bytes, zero-filled) because games read internal
 * fields at higher offsets (rect pointers, frame buffers, etc.).  Without enough
 * zeroed space, pointer fields contain heap garbage → game dereferences them →
 * infinite loop / crash.
 */

import { IModule } from "../core/module";
import { Process } from "../core/process";
import { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { Logger, LogCategory } from "../core/logger";
import { System } from "../core/system";
import { EmulatorConfig } from "../core/emulator-config-manager";
import { videoEngine } from "../../video/video-engine";
import { CTRL_PLAY_CURSOR, CTRL_BUFFER_BYTES, CTRL_BLOCK_ALIGN, CTRL_SAMPLE_RATE, CTRL_STATE, STATE_PLAYING } from "../../audio/audio-ring-buffer";
import { DirectDrawSurfaceObject, DirectDrawSurfaceState, isRenderSurface, type BitmapTextureSurface } from "./ddraw/com-objects";
import { setAuthorityCpu, surfaceHasActiveWriteLease, unionSurfaceDirtyRegion } from "./ddraw/surface-sync";
import { BB, BINKBUFFER_ALLOC_BYTES, binkSurfaceForPixelFormat, blitBinkRects, type BinkRect } from "./bink-buffer";
import { markD3D8SurfaceWritten, resolveD3D8TextureSurface } from "./d3d8/shared-state";
import { resolveD3D9LockedTextureTarget, d3d9TextureUploadSeq } from "./d3d9/shared-state";
import { readAnsiFromGuest } from "./codepage-utils";
import { Mem } from "../core/memory/mem-accessor";
import { isValidAddress, overlapsThunkCode } from "../core/memory/address-guard";
import { Glide2x } from "./glide2x";
import { VideoFrameViews } from "../video/video-routing-types";
import { readPeVersionString, readPeFixedFileVersion } from "../core/pe-version";
import { readStdcallRetBytes } from "@bottleship/formats/pe";
import { APIRegistry } from "../core/api-registry";
import { savestateParticipants, savestatesEnabled, stateKeys, type FieldPolicy } from "../savestate/participant";
import { CaptureRefusal } from "../savestate/object-codecs";
import type { SaveValue } from "../savestate/value-codec";
import {
    BinkStructLayout, BINK_LAYOUT_DEFAULT, BINK_SET_VOLUME_DECORATED_POPS,
    binkBuildFor, selectBinkBuild,
} from "./bink-struct";
import {
    BFB, BinkPlane, BINKFRAMEBUFFERS_SIZE, bgraToBinkPlanes, binkFrameBuffersNeed, binkOwnFrameBuffersBytes, binkPlaneBytes,
    binkPlaneGeometry, describeBinkFrameBuffers, planeOffset, writeBinkOwnFrameBuffers,
    type BinkPlaneTarget,
} from "./bink-frame-buffers";
import {
    BINK_HEADER_BYTES, BINK_OPEN_ALPHA, BINK_OPEN_NO_FRAME_BUFFERS, BINK_OPEN_WILL_LOOP, BINKREALTIME_SIZE, BRT, BinkRealtimeRing, MAX_SELECTED_TRACKS,
    binkOpenFlags, findBinkKeyFrame, parseBinkHeader, readBinkFrameIndex, readBinkOpenOptions, readBinkTracks, type BinkOpenOptions, type BinkTrack,
} from "./bink-header";
import { applyBinkSound, changeBinkTracks, chooseBinkTracks, newBinkSound, type BinkSound, type BinkTrackSound } from "./bink-sound";
import { reportSoundFailure } from "../core/audio/host-audio";

/** The one export whose argument list RAD changed without changing its decorated name. */
const BINK_SET_VOLUME_EXPORT = "_BinkSetVolume@8";

// Real HBINK structs are 300-500+ bytes depending on SDK version.  Games read
// internal fields (rect pointers, frame buffer ptrs) at offsets well beyond our
// populated header.  Allocate generously and zero-fill so all pointer fields
// are NULL and all counts are 0 — prevents games from dereferencing garbage.
const BINK_HANDLE_SIZE = 2048;
const BINK_FILE_HANDLE = 0x00800000;
const BINK_LEGACY_FILE_HANDLE = 0x08000000;
/** Copy→upload has to be one frame apart to be evidence the upload took those pixels. */
const SAME_FRAME_MS = 34;
/** Consecutive same-frame uploads before an app is believed to publish the movie itself.
 *  One coincidence is not cadence; a real per-frame upload path clears this immediately. */
const UPLOAD_CADENCE_FRAMES = 3;
/** …and how many frames without one before the belief expires. A clip that stops feeding
 *  the app's own upload path (a seek, a second clip on the same handle) must get the
 *  overlay back; a latch with no way down is a permanent decision from a transient one. */
const UPLOAD_LATCH_DECAY_FRAMES = 30;

/** What the "the app publishes these pixels itself" latch reads, and what it carries. */
export interface UploadLatchState {
    latched: boolean;
    inStep: number;
    framesWithoutMatch: number;
    lastUploadSeq: number;
}

/**
 * One frame's step of the latch that suppresses our video overlay.
 *
 * The upload counter is PROCESS-WIDE, so "an upload happened" is not evidence on its own —
 * a HUD atlas upload mid-clip would latch it for the session. Evidence is CAUSAL: this
 * session's copy went into a D3D9 lock staging buffer AND an upload landed in the same
 * frame, repeatedly. Pure so the cadence and the decay are testable without a device.
 *
 * Deliberately conservative, and therefore NOT the whole answer: an app that copies into a
 * private buffer and uploads FROM it offers no pointer link at all, so this can never speak
 * for it. What keeps the plane off that app's UI is the composite policy, which declines to
 * cover a frame the guest drew a scene into (video/video-plane-policy.ts).
 */
export function stepUploadLatch(prev: UploadLatchState, obs: {
    uploadSeq: number;
    /** This session's copy destination resolved to a D3D9 texture lock — the causal link. */
    hasLockTarget: boolean;
    msSinceCopy: number;
}): UploadLatchState {
    // The first sample only establishes a baseline; it cannot itself be a change.
    const uploaded = prev.lastUploadSeq !== -1 && prev.lastUploadSeq !== obs.uploadSeq;
    const matched = uploaded && obs.hasLockTarget && obs.msSinceCopy <= SAME_FRAME_MS;
    if (matched) {
        const inStep = prev.inStep + 1;
        return {
            latched: prev.latched || inStep >= UPLOAD_CADENCE_FRAMES,
            inStep,
            framesWithoutMatch: 0,
            lastUploadSeq: obs.uploadSeq,
        };
    }
    const framesWithoutMatch = prev.framesWithoutMatch + 1;
    return {
        latched: prev.latched && framesWithoutMatch < UPLOAD_LATCH_DECAY_FRAMES,
        inStep: 0,
        framesWithoutMatch,
        lastUploadSeq: obs.uploadSeq,
    };
}

/** The anchors BinkWait paces against. */
export interface BinkPacingState {
    audioBaselineMs: number;
    frameDecodeCount: number;
    lastPlayCursor: number;
    audioWrapCount: number;
    lastFrameMs: number;
    /** When the first frame came, for a movie that has no sound to keep time by; -1 = not yet. */
    wallBaselineMs: number;
}

/** Where BinkWait expects the audio clock to be before frame `frameDecodeCount` may run. */
export function binkWaitTargetMs(s: BinkPacingState, msPerFrame: number): number {
    return s.audioBaselineMs + s.frameDecodeCount * msPerFrame;
}

/**
 * Put the pacing anchors back where a clip that just started has them.
 *
 * A loop wrap or a BinkGoto moves the video timeline but not these, so every frame after
 * one is paced against a baseline taken at frame 0 of the previous pass — the target sits
 * far in the past and BinkWait answers "ready" for every frame. The audio ring's own
 * wrap accounting has to go with it, or the re-established baseline lands in a clock the
 * following reads do not use.
 */
export function rebaseBinkPacing(s: BinkPacingState): void {
    s.audioBaselineMs = -1;   // re-sampled by the next decode with active audio
    s.frameDecodeCount = 0;
    s.lastPlayCursor = 0;
    s.audioWrapCount = 0;
    s.lastFrameMs = 0;
    s.wallBaselineMs = -1;
}

/**
 * Keep the wall clock of a movie at frame `frameDecodeCount`, which came at `lastFrameMs`. As in
 * the library, a frame that is more than two frame times late begins the count anew: a program
 * that was held up goes on from there and does not rush through the frames it missed.
 */
export function stepBinkWallClock(s: BinkPacingState, msPerFrame: number): void {
    const before = (s.frameDecodeCount - 1) * msPerFrame;
    if (s.wallBaselineMs < 0 || s.lastFrameMs - s.wallBaselineMs - before > 2 * msPerFrame) s.wallBaselineMs = s.lastFrameMs - before;
}

/** BinkWait's answer by the wall clock: is it too early for the next frame? */
export function binkWallClockEarly(s: BinkPacingState, msPerFrame: number, now: number): boolean {
    return now < s.wallBaselineMs + s.frameDecodeCount * msPerFrame;
}

/** The movie stood still for `ms`; its clocks go on where they were. */
export function resumeBinkPacing(s: BinkPacingState, ms: number): void {
    if (s.wallBaselineMs >= 0) s.wallBaselineMs += ms;
    if (s.lastFrameMs > 0) s.lastFrameMs += ms;
}

/**
 * BINKSURFACE* — the destination pixel format, named by the GAME in the low nibble
 * (BINKSURFACEMASK) of the `flags` argument to BinkCopyToBuffer/BinkCopyToBufferRect.
 *
 * This is the only authoritative source for the format: the destination is a bare
 * pointer + pitch, so nothing about its layout can be derived, and a title that never
 * calls BinkDDSurfaceType/BinkBufferOpen declares its format here and nowhere else.
 * Guessing bytes-per-pixel from `pitch / width` is a fallback for the flags==8P case
 * only (see binkSurfaceFromFlags).
 */
export const enum BinkSurface {
    P8       = 0,   // 8-bit palette indices
    BGR24    = 1,   // BINKSURFACE24
    RGB24    = 2,   // BINKSURFACE24R
    BGRA32   = 3,   // BINKSURFACE32
    RGBA32   = 4,   // BINKSURFACE32R
    BGRA32A  = 5,   // BINKSURFACE32A
    RGBA32A  = 6,   // BINKSURFACE32RA
    ARGB4444 = 7,
    ARGB1555 = 8,   // BINKSURFACE5551
    XRGB1555 = 9,   // BINKSURFACE555
    RGB565   = 10,
    RGB655   = 11,
    RGB664   = 12,
    YUY2     = 13,
    UYVY     = 14,
    YV12     = 15,
}
const BINKSURFACE_MASK = 0xF;

/** Bytes per pixel per BINKSURFACE type; 0 = a packed/planar YUV we do not emit. */
const BINK_SURFACE_BPP: readonly number[] = [1, 3, 3, 4, 4, 4, 4, 2, 2, 2, 2, 2, 2, 0, 0, 0];

function binkSurfaceBpp(surf: BinkSurface): number {
    return BINK_SURFACE_BPP[surf] || 4;
}

/**
 * Destination format the game declared, or -1 when it declared nothing usable.
 *
 * BINKSURFACE8P is 0, which is indistinguishable from "passed no flags at all" — and
 * our BinkDDSurfaceType hands back 0 precisely because we cannot know the caller's SDK
 * constants — so 0 stays with the pitch/surface heuristic rather than forcing 8bpp
 * palettized output. The YUV types have no BGRA-sourced packer here.
 */
function binkSurfaceFromFlags(flags: number): BinkSurface | -1 {
    const surf = (flags & BINKSURFACE_MASK) as BinkSurface;
    if (surf === BinkSurface.P8) return -1;
    return BINK_SURFACE_BPP[surf] > 0 ? surf : -1;
}

/** The BINKSURFACE type the legacy bytes-per-pixel heuristic stands for. */
function binkSurfaceFromBpp(bpp: number): BinkSurface {
    switch (bpp) {
        case 1:  return BinkSurface.P8;
        case 2:  return BinkSurface.RGB565;
        case 3:  return BinkSurface.BGR24;
        default: return BinkSurface.BGRA32;
    }
}

/**
 * Detect destination bytes-per-pixel from pitch and destination row width in pixels.
 * Using video width here breaks D3D8 texture targets (e.g. 512-wide surface, 640-wide Bink).
 */
function detectDestBpp(pitch: number, destRowPixels: number): number {
    if (pitch <= 0 || destRowPixels <= 0) return 4;
    if (pitch % destRowPixels === 0) {
        const bpp = pitch / destRowPixels;
        if (bpp === 1 || bpp === 2 || bpp === 3 || bpp === 4) return bpp;
    }
    return 4;
}

/**
 * Destination row width in pixels for BinkCopyToBuffer. A BINKSURFACE declared in `flags`
 * fixes the bytes per pixel, so the row is pitch / bpp; the pitch heuristic would read a
 * 16-bit row's pitch as a 32-bit row half as wide and copy only its left half.
 */
export function binkDestRowPixels(pitch: number, flags: number, storedBpp: number, surface: BitmapTextureSurface | null): number {
    const declared = binkSurfaceFromFlags(flags);
    return inferDestRowPixels(pitch, declared !== -1 ? binkSurfaceBpp(declared) : storedBpp, surface);
}

function inferDestRowPixels(pitch: number, storedBpp: number, surface: BitmapTextureSurface | null): number {
    if (surface?.width) return surface.width;
    if (storedBpp > 0 && pitch > 0 && pitch % storedBpp === 0) return pitch / storedBpp;
    if (pitch > 0) {
        for (const bpp of [4, 3, 2, 1]) {
            if (pitch % bpp === 0) {
                const w = pitch / bpp;
                if (w >= 16 && w <= 4096) return w;
            }
        }
    }
    return 0;
}

function isGpuVideoPresenterActive(): boolean {
    return !!System.getInstance().services.render.getActive()?.suppressGdiOverlay;
}

/** Pack one BGRA pixel into the 16-bit layout `surf` names. */
export function pack16(surf: BinkSurface, b: number, g: number, r: number, a: number): number {
    switch (surf) {
        case BinkSurface.ARGB4444: return ((a & 0xF0) << 8) | ((r & 0xF0) << 4) | (g & 0xF0) | (b >> 4);
        case BinkSurface.ARGB1555: return (a >= 0x80 ? 0x8000 : 0) | ((r & 0xF8) << 7) | ((g & 0xF8) << 2) | (b >> 3);
        case BinkSurface.XRGB1555: return ((r & 0xF8) << 7) | ((g & 0xF8) << 2) | (b >> 3);
        case BinkSurface.RGB655:   return ((r & 0xFC) << 8) | ((g & 0xF8) << 2) | (b >> 3);
        case BinkSurface.RGB664:   return ((r & 0xFC) << 8) | ((g & 0xFC) << 2) | (b >> 4);
        default:                   return ((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3); // RGB565
    }
}

/** 4x4 Bayer thresholds, 0..15 — the same pattern the WASM RGB565 packer uses. */
const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

/**
 * Ordered-dithered quantization of an 8-bit channel to n bits, in the quantizer's own
 * domain: k = floor(v·(2ⁿ−1)/255 + t/16). Dithering v>>(8−n) instead sits half a step high
 * once the surface is expanded back ((k<<3)|(k>>2)). `t` is the 0..15 Bayer threshold.
 */
export function quant(v: number, n: number, t: number): number {
    const levels = (1 << n) - 1;
    return ((v * levels * 16 + t * 255) / 4080) | 0;
}

/** pack16 with the Bayer threshold `t` applied to every colour channel. */
export function pack16Dithered(surf: BinkSurface, b: number, g: number, r: number, a: number, t: number): number {
    switch (surf) {
        case BinkSurface.ARGB4444: return ((a & 0xF0) << 8) | (quant(r, 4, t) << 8) | (quant(g, 4, t) << 4) | quant(b, 4, t);
        case BinkSurface.ARGB1555: return (a >= 0x80 ? 0x8000 : 0) | (quant(r, 5, t) << 10) | (quant(g, 5, t) << 5) | quant(b, 5, t);
        case BinkSurface.XRGB1555: return (quant(r, 5, t) << 10) | (quant(g, 5, t) << 5) | quant(b, 5, t);
        case BinkSurface.RGB655:   return (quant(r, 6, t) << 10) | (quant(g, 5, t) << 5) | quant(b, 5, t);
        case BinkSurface.RGB664:   return (quant(r, 6, t) << 10) | (quant(g, 6, t) << 4) | quant(b, 4, t);
        default:                   return (quant(r, 5, t) << 11) | (quant(g, 6, t) << 5) | quant(b, 5, t); // RGB565
    }
}

/**
 * Copy one row of decoded pixels into the destination format the game declared.
 * The decoder emits BGRA: [B, G, R, A], i.e. little-endian u32 A<<24|R<<16|G<<8|B.
 *
 * The 16bpp packers use Uint32Array/Uint16Array views where alignment allows
 * (~3-5x over byte-at-a-time); BINKSURFACE32 is already native DDraw order (memcpy).
 * `ditherRow` >= 0 orders-dithers the 16bpp packing with that row's Bayer phase
 * (quality.videoDither); -1 truncates, which is what the game's own blitter did.
 */
function copyDecodedRow(
    src: Uint8Array, srcOff: number,
    dst: Uint8Array, dstOff: number,
    width: number, surf: BinkSurface,
    ditherRow = -1,
): void {
    switch (surf) {
        case BinkSurface.P8:
            // BGRA → luminance as palette index (rough approximation)
            for (let x = 0; x < width; x++) {
                const si = srcOff + x * 4;
                dst[dstOff + x] = (src[si + 2] * 77 + src[si + 1] * 150 + src[si] * 29) >> 8;
            }
            return;

        case BinkSurface.BGR24:
            for (let x = 0; x < width; x++) {
                const si = srcOff + x * 4;
                const di = dstOff + x * 3;
                dst[di] = src[si];
                dst[di + 1] = src[si + 1];
                dst[di + 2] = src[si + 2];
            }
            return;

        case BinkSurface.RGB24:
            for (let x = 0; x < width; x++) {
                const si = srcOff + x * 4;
                const di = dstOff + x * 3;
                dst[di] = src[si + 2];
                dst[di + 1] = src[si + 1];
                dst[di + 2] = src[si];
            }
            return;

        case BinkSurface.RGBA32:
        case BinkSurface.RGBA32A:
            for (let x = 0; x < width; x++) {
                const si = srcOff + x * 4;
                const di = dstOff + x * 4;
                dst[di] = src[si + 2];
                dst[di + 1] = src[si + 1];
                dst[di + 2] = src[si];
                dst[di + 3] = src[si + 3];
            }
            return;

        case BinkSurface.BGRA32:
        case BinkSurface.BGRA32A:
            dst.set(src.subarray(srcOff, srcOff + width * 4), dstOff);
            return;

        default: {
            const srcAbs = src.byteOffset + srcOff;
            const dstAbs = dst.byteOffset + dstOff;
            if (ditherRow >= 0) {
                const th = (ditherRow & 3) * 4;
                for (let x = 0; x < width; x++) {
                    const si = srcOff + x * 4;
                    const v = pack16Dithered(surf, src[si], src[si + 1], src[si + 2], src[si + 3], BAYER4[th + (x & 3)]);
                    const di = dstOff + x * 2;
                    dst[di]     = v & 0xFF;
                    dst[di + 1] = (v >> 8) & 0xFF;
                }
            } else if ((srcAbs & 3) === 0 && (dstAbs & 1) === 0) {
                const src32 = new Uint32Array(src.buffer, srcAbs, width);
                const dst16 = new Uint16Array(dst.buffer, dstAbs, width);
                for (let x = 0; x < width; x++) {
                    const px = src32[x];
                    dst16[x] = pack16(surf, px & 0xFF, (px >>> 8) & 0xFF, (px >>> 16) & 0xFF, (px >>> 24) & 0xFF);
                }
            } else {
                for (let x = 0; x < width; x++) {
                    const si = srcOff + x * 4;
                    const v = pack16(surf, src[si], src[si + 1], src[si + 2], src[si + 3]);
                    const di = dstOff + x * 2;
                    dst[di]     = v & 0xFF;
                    dst[di + 1] = (v >> 8) & 0xFF;
                }
            }
            return;
        }
    }
}

/** Per-open session: maps guest ptr → JS-side video engine handle */
interface BinkSession {
    guestPtr:    number;  // pointer returned to game
    engineHandle: number; // video engine handle
    width:       number;
    height:      number;
    frameCount:  number;
    fps:         number;
    lastFrameMs: number;  // performance.now() after last DoFrame decode
    paused:      boolean; // BinkPause state
    pausedAtMs:  number;
    loggedCopy:  boolean; // one-shot diagnostic log for CopyToBuffer
    eof:         boolean; // true after first EOF from decoder
    // Audio sync fields
    /** The first track's control block: the clock that the frames follow. */
    audioCtrl:       Int32Array | null;
    lastPlayCursor:  number;
    audioWrapCount:  number;
    audioBaselineMs: number;   // -1 = not set
    wallBaselineMs:  number;   // -1 = not set
    frameDecodeCount: number;
    destPtr: number;
    destPitch: number;
    destHeight: number;
    destX: number;
    destY: number;
    destBpp: number;
    explicitDdrawSurface: DirectDrawSurfaceState | null;
    explicitGlideSurfacePtr: number;
    /** Geometry of the D3D9 texture lock the last copy destination fell inside, if any.
     *  Sampled at COPY time — the guest unlocks right after, and by the time the sink is
     *  chosen the lock is gone. */
    d3d9LockTarget: { pitch: number; width: number; height: number } | null;
    /** Last observed value of the global D3D9 texture-upload counter, sampled per copy.
     *  -1 until the first sample: the first observation establishes a baseline and cannot
     *  itself be a change. */
    lastTextureUploadSeq: number;
    /** The app was SEEN uploading a texture between two of its own BinkCopyToBuffer calls.
     *  That is the only observation that catches an app which copies into a private buffer
     *  and locks its texture afterwards — the pointer tests never see the two coincide. */
    appUploadsItsOwnFrames: boolean;
    /** How many consecutive copies were followed by a texture upload in the same frame. */
    uploadsInStepWithCopy: number;
    /** Consecutive latch steps with no matching upload; the latch decays after this many. */
    framesWithoutMatchingUpload: number;
    /** frameDecodeCount the latch was last stepped for — the hint is asked twice per frame
     *  (DoFrame and NextFrame) and a per-frame observation must not be counted twice. */
    latchSteppedForFrame: number;
    lastCopyAtMs: number;
    hasBufferApiHint: boolean;
    hasPointerFault: boolean;
    videoOn: boolean;   // BinkSetVideoOnOff — mutes video path only, audio/timing keep running
    /** The audio tracks of the file, in its order. */
    tracks: BinkTrack[];
    sound: BinkSound;
    ioSize:  number;    // IO buffer size hint set by BinkSetIOSize before BinkOpen
    /** The frame rate as the file states it; neither is ever 0, because games divide by both. */
    frameRate: number;
    frameRateDiv: number;
    /** HBINK.OpenFlags as BinkOpen left them. */
    openFlags: number;
    /** The BINKFRAMEBUFFERS the frames are decoded into: Bink's own set until BinkRegisterFrameBuffers
     *  names another. 0 when there is none. */
    frameBuffers: number;
    /** The block that BinkOpen allocated for Bink's own set; BinkClose frees it. */
    ownFrameBuffers: number;
    /** frameDecodeCount when the program last had BinkCopyToBuffer hand it a frame. */
    copiedFrame: number;
    /** An unusable plane was reported; the next frame would only repeat it. */
    frameBuffersFault: boolean;
    /** Frame offsets out of the file, bit 0 = key frame; null when the table was unreadable. */
    frameIndex: Uint32Array | null;
    realtime: BinkRealtimeRing;
    /** BinkControlBackgroundIO's suspend state. */
    ioSuspended: number;
}

interface BinkBufferSession {
    /** Guest BINKBUFFER the app holds (bink-buffer.ts). */
    handle: number;
    hwnd: number;
    width: number;
    height: number;
    flags: number;
    locked: boolean;
    lastBlitAtMs: number;
    /** Guest pixels BinkCopyToBuffer fills through buf->Buffer. */
    pixels: number;
    pitch: number;
    bytesPerPixel: number;
    /** BinkBufferSetOffset: where in the window's client area the blit lands. */
    destX: number;
    destY: number;
}

/** The track numbers a program names; what it does not have the right to read is no track. */
function readTrackList(address: number, count: number): number[] {
    const list: number[] = [];
    for (let i = 0; i < count; i++) {
        const track = Mem.readUint32(address + i * 4);
        if (track === null) break;
        list.push(track);
    }
    return list;
}

/** A program that copied a frame out counts as one that copies them for this many decodes: it may
 *  leave some out when it is late, and one that stops for good is back at the frame buffers. */
const COPY_HOLDS_FRAMES = 30;

/** bink.h: BinkStartAsyncThread takes 0 to 7. */
const BINK_ASYNC_THREADS = 8;

/** Size of the string BinkGetError points at. */
const BINK_ERROR_BYTES = 256;

const DEFAULT_SOUND_ABI: { volumeTakesTrack: boolean; defaultTracks: readonly number[] } = { volumeTakesTrack: false, defaultTracks: [0] };

export const BINKW32_FIELDS = {
    name: 'transient', exports: 'host', process: 'host', sessions: 'transient', lastSurfaceBpp: 'save', layout: 'derive',
    buildResolution: 'derive', binkBuffers: 'transient', ddPrimary: 'save', pendingIoSize: 'save', apiCallLog: 'transient',
    errorPtr: 'derive', asyncThreads: 'save', asyncStops: 'save', soundAbi: 'derive', soundTracks: 'save',
} as const satisfies Record<string, FieldPolicy>;

export interface BinkW32State {
    lastSurfaceBpp: number;
    ddPrimary: number;
    pendingIoSize: number;
    asyncThreads: number;
    asyncStops: number;
    soundTracks: number[] | null;
}

export const BINKW32_SCHEMA = {
    module: BINKW32_FIELDS,
    state: stateKeys<BinkW32State>({ lastSurfaceBpp: true, ddPrimary: true, pendingIoSize: true, asyncThreads: true, asyncStops: true, soundTracks: true }),
};

export class BinkW32 implements IModule {
    name = "binkw32";
    exports: Record<string, ThunkImplementation> = {};

    private process!: Process;

    /** Maps guest BinkHandle ptr → session */
    private sessions: Map<number, BinkSession> = new Map();

    /** Surface bpp determined by BinkDDSurfaceType (0 = not yet called) */
    private lastSurfaceBpp: number = 0;

    /** HBINK field offsets for the binkw32.dll this title ships (see bink-struct.ts). */
    private layout: BinkStructLayout = BINK_LAYOUT_DEFAULT;
    /** In-flight or completed build resolution; null before the first load. A boolean
     *  flag set at entry would let a BinkOpen arriving during the file read see
     *  "resolved" and use the PREVIOUS game's layout. */
    private buildResolution: Promise<void> | null = null;
    private binkBuffers = new Map<number, BinkBufferSession>();
    /** IDirectDrawSurface BinkBufferSetDDPrimary named: where BinkBufferBlit draws. */
    private ddPrimary = 0;
    /** Bink's static error string, allocated on first BinkGetError. */
    private errorPtr = 0;

    /**
     * Global IO buffer size hint set by BinkSetIOSize(iosize) before BinkOpen.
     * Stored here and copied into the session's ioSize field at open time.
     * Native Bink uses this to size its read-ahead ring buffer; we track it
     * for ABI faithfulness but don't use it to actually size any buffer.
     */
    private pendingIoSize: number = 0;

    /** Which of Bink's decode threads the program has started, by bit; and which it has asked to stop. There are none:
     *  the engine decodes a frame within the call that asks for it. */
    private asyncThreads = 0;
    private asyncStops = 0;

    /** What the shipped release does differently with sound: whether its BinkSetVolume@8 takes a track,
     *  and what plays when BINKSNDTRACK is set and BinkSetSoundTrack was not called. */
    private soundAbi = DEFAULT_SOUND_ABI;
    /** What BinkSetSoundTrack named for the next BinkOpen. */
    private soundTracks: number[] | null = null;

    /** Diagnostic: log first N API calls per session to trace game's video loop pattern */
    private apiCallLog: Map<number, number> = new Map();
    private _logApi(bink: number, name: string, extra = ""): void {
        const count = (this.apiCallLog.get(bink) ?? 0) + 1;
        this.apiCallLog.set(bink, count);
        if (count <= 30) {
            const s = this.sessions.get(bink);
            const frame = s ? s.frameDecodeCount : "?";
            Logger.log(LogCategory.SYSTEM,
                `[BINK-TRACE] #${count} ${name} bink=0x${bink.toString(16)} frame=${frame}${extra ? " " + extra : ""}`);
        }
    }

    private getMemory(): Uint8Array {
        return this.process.getCurrentMemory();
    }

    private writeU32(mem: Uint8Array, addr: number, value: number): void {
        if (Mem.writeUint32(addr, value >>> 0)) {
            return;
        }
        if (addr >= 0 && addr + 4 <= mem.length && !overlapsThunkCode(addr, 4)) {
            mem[addr] = value & 0xFF;
            mem[addr + 1] = (value >> 8) & 0xFF;
            mem[addr + 2] = (value >> 16) & 0xFF;
            mem[addr + 3] = (value >> 24) & 0xFF;
        }
    }

    private readU32(mem: Uint8Array, addr: number): number {
        return (mem[addr] | (mem[addr+1] << 8) | (mem[addr+2] << 16) | (mem[addr+3] << 24)) >>> 0;
    }

    private validateWritableSpan(address: number, size: number): boolean {
        if (address <= 0 || size <= 0) return false;
        const mem = this.getMemory();
        if (address + size > mem.length) return false;
        if (overlapsThunkCode(address, size)) return false;
        const space = System.getInstance().process?.addressSpace;
        if (space && !space.validateRange(address, size, "w")) return false;
        return true;
    }

    private errorBuffer(): number {
        if (!this.errorPtr) {
            const ptr = this.process.memory.alloc(BINK_ERROR_BYTES, "THUNK_DATA", "rw");
            if (ptr && this.writeBytesChecked(ptr, new Uint8Array(BINK_ERROR_BYTES))) this.errorPtr = ptr;
        }
        return this.errorPtr;
    }

    private setError(text: string): void {
        const ptr = this.errorBuffer();
        if (!ptr) return;
        const bytes = new Uint8Array(BINK_ERROR_BYTES);
        bytes.set(new TextEncoder().encode(text).subarray(0, BINK_ERROR_BYTES - 1));
        this.writeBytesChecked(ptr, bytes);
    }

    private writeBytesChecked(address: number, bytes: Uint8Array): boolean {
        if (!this.validateWritableSpan(address, bytes.length)) {
            return false;
        }
        return Mem.writeBytes(address, bytes) === bytes.length;
    }

    private resolveDdrawSurfaceStateBySurfacePtr(surfacePtr: number): DirectDrawSurfaceState | null {
        if (!surfacePtr) return null;
        const sys = System.getInstance();
        const objs = sys.resourceProvider.getComObjectsBySurfacePtr(surfacePtr);
        for (const obj of objs) {
            if (obj instanceof DirectDrawSurfaceObject) {
                const state = obj.getState();
                if (state.surfacePtr === surfacePtr) {
                    return state;
                }
            }
        }
        return null;
    }

    private resolveBitmapTextureTarget(addr: number): BitmapTextureSurface | null {
        const ddraw = this.resolveDdrawSurfaceStateBySurfacePtr(addr);
        if (ddraw?.surfaceType === "bitmap_texture") {
            return ddraw;
        }
        return resolveD3D8TextureSurface(addr);
    }

    /** A D3D8 texture uploads through its device; a DDraw surface is flagged directly. */
    private markCopyTargetWritten(dest: BitmapTextureSurface | null): void {
        if (dest && !markD3D8SurfaceWritten(dest)) dest.gpuNeedsUpload = true;
    }

    private resolveGlideLfbPointer(surfacePtr: number): number {
        if (!surfacePtr) return 0;
        const glide = System.getInstance().process?.getModule("glide2x") as Glide2x | undefined;
        const lfb = glide?.findLfbSurfaceByDataPtr?.(surfacePtr);
        return lfb ? surfacePtr : 0;
    }

    private updateExplicitSinkHints(s: BinkSession, surfacePtr: number): void {
        const bitmap = this.resolveBitmapTextureTarget(surfacePtr);
        if (!bitmap) {
            const locked = resolveD3D9LockedTextureTarget(surfacePtr);
            if (locked) s.d3d9LockTarget = locked;
        }
        s.explicitDdrawSurface = bitmap;
        if (bitmap && isRenderSurface(bitmap)) {
            setAuthorityCpu(bitmap);
        }
        s.explicitGlideSurfacePtr = bitmap ? 0 : this.resolveGlideLfbPointer(surfacePtr);
    }

    private getCopyGeometry(
        s: BinkSession,
        destPtr: number,
        pitch: number,
        destH: number,
        destX: number,
        destY: number,
        storedBpp: number,
        flags: number,
    ): { surf: BinkSurface; destBpp: number; copyWidth: number; rows: number; destSurface: BitmapTextureSurface | null } {
        const destSurface = this.resolveBitmapTextureTarget(destPtr);
        const declared = binkSurfaceFromFlags(flags);
        const destRowPixels = binkDestRowPixels(pitch, flags, storedBpp, destSurface);
        const surf = declared !== -1
            ? declared
            : binkSurfaceFromBpp(storedBpp || detectDestBpp(pitch, destRowPixels || s.width));
        const destBpp = binkSurfaceBpp(surf);
        const maxWidth = destRowPixels > 0 ? Math.max(0, destRowPixels - destX) : s.width;
        const maxHeight = destSurface
            ? Math.max(0, destSurface.height - destY)
            : Math.max(0, destH - destY);
        const copyWidth = Math.min(s.width, maxWidth);
        const rows = Math.min(s.height, destH - destY, maxHeight);
        return { surf, destBpp, copyWidth, rows, destSurface };
    }

    /** The BinkBuffer whose pixels `ptr` points into — Bink, not the app, presents those. */
    private binkBufferAt(ptr: number): BinkBufferSession | null {
        if (!ptr) return null;
        for (const b of this.binkBuffers.values()) {
            if (ptr >= b.pixels && ptr < b.pixels + b.pitch * b.height) return b;
        }
        return null;
    }

    /** The DirectDraw primary BinkBufferBlit writes into, when it can (same pixel size). */
    private binkBufferPrimary(b: BinkBufferSession): DirectDrawSurfaceState | null {
        if (!this.ddPrimary) return null;
        const obj = System.getInstance().resourceProvider.getComObjectByAddressFast(this.ddPrimary);
        const state = obj instanceof DirectDrawSurfaceObject ? obj.getState() : null;
        return state?.surfacePtr && (state.format.bpp >> 3) === b.bytesPerPixel ? state : null;
    }

    /**
     * Whether the program draws the movie from its frame buffers. Bink has no other use for a
     * registered set. Its own set is there for nearly every movie, and a program that has
     * BinkCopyToBuffer hand it the frames does not look at it.
     */
    private showsFrameBuffers(s: BinkSession): boolean {
        if (!s.frameBuffers) return false;
        return s.frameBuffers !== s.ownFrameBuffers || s.frameDecodeCount - s.copiedFrame > COPY_HOLDS_FRAMES;
    }

    /** Give the movie the set that BinkOpen allocates; false when there is no memory for it. */
    private openFrameBuffers(s: BinkSession): boolean {
        const { frameBuffers, ownFrameBuffers } = this.layout;
        if (frameBuffers === null || ownFrameBuffers === null || s.openFlags & BINK_OPEN_NO_FRAME_BUFFERS) return true;
        const need = binkFrameBuffersNeed(s.width, s.height, s.frameCount, (s.openFlags & BINK_OPEN_ALPHA) !== 0);
        const set = this.process.memory.alloc(binkOwnFrameBuffersBytes(need), "HEAP", "rw", 16);
        if (!set) return false;
        const m = this.getMemory();
        writeBinkOwnFrameBuffers(m, set, need);
        this.writeU32(m, s.guestPtr + frameBuffers, set);
        this.writeU32(m, s.guestPtr + ownFrameBuffers, set);
        s.frameBuffers = s.ownFrameBuffers = set;
        return true;
    }

    private hasAppManagedSink(s: BinkSession): boolean {
        if (this.showsFrameBuffers(s)) return true;
        // A BinkBuffer is presented by BinkBufferBlit; without a DirectDraw primary to draw
        // into, the video plane stands in for the window blit.
        const bb = this.binkBufferAt(s.destPtr);
        if (bb) return !!this.binkBufferPrimary(bb);
        if (s.explicitDdrawSurface || s.explicitGlideSurfacePtr) return true;
        if (!s.destPtr && !s.hasBufferApiHint) return false;
        // Morrowind-style D3D8: BinkCopyToBuffer → raw malloc buffer, then custom GPU upload.
        // Until we resolve a real texture/surface, don't block the video overlay fallback.
        if (isGpuVideoPresenterActive() && !this.resolveBitmapTextureTarget(s.destPtr)) {
            return false;
        }
        return true;
    }

    private getRoutingTargetHint(s: BinkSession): { kind: "none" | "ddraw_surface" | "glide_lfb" | "app_buffer"; valid: boolean; surfacePtr?: number; pitch?: number; width?: number; height?: number; note?: string } {
        const bb = this.binkBufferAt(s.destPtr);
        if (bb && !this.binkBufferPrimary(bb)) {
            return { kind: "none", valid: false, note: "BinkBuffer without a DirectDraw primary" };
        }
        if (this.showsFrameBuffers(s)) {
            return { kind: "app_buffer", valid: true, width: s.width, height: s.height,
                note: s.frameBuffers === s.ownFrameBuffers ? "Bink's own frame buffers" : "registered frame buffers" };
        }
        if (s.explicitDdrawSurface?.surfacePtr) {
            return {
                kind: "ddraw_surface",
                valid: true,
                surfacePtr: s.explicitDdrawSurface.surfacePtr,
                pitch: s.explicitDdrawSurface.pitch,
                width: s.explicitDdrawSurface.width,
                height: s.explicitDdrawSurface.height,
            };
        }
        if (s.explicitGlideSurfacePtr) {
            return {
                kind: "glide_lfb",
                valid: true,
                surfacePtr: s.explicitGlideSurfacePtr,
                pitch: s.destPitch,
                width: s.width,
                height: s.height,
            };
        }
        if (s.destPtr || s.hasBufferApiHint) {
            const gpuPresenter = isGpuVideoPresenterActive();
            const resolvedSurface = s.destPtr ? this.resolveBitmapTextureTarget(s.destPtr) : null;
            // Real Bink presents NOTHING: BinkCopyToBuffer fills the app's buffer and stops
            // there. Our video overlay exists only for the shape where the app's own upload
            // path loses those pixels (Morrowind's D3D8 custom upload) — so the moment we can
            // see that path running, the overlay is wrong: it composites the movie OVER the
            // frame the app just drew, hiding the UI on top of it (Far Cry's menu, whose
            // backdrop loop is copied into the game's own texture every frame).
            // A D3D9 LockRect staging buffer is uploaded by the guest's own UnlockRect, so
            // it stays visible under a GPU presenter — without this the sink falls back to
            // the video overlay, which presents the movie OVER the game's own frame and
            // hides the UI a menu draws on top of its background loop.
            const lockedTexture = resolvedSurface
                ? null
                : (s.destPtr ? resolveD3D9LockedTextureTarget(s.destPtr) : null) ?? s.d3d9LockTarget;
            // Asked twice per frame (DoFrame and NextFrame); the observation is per-frame.
            if (s.latchSteppedForFrame !== s.frameDecodeCount) {
                s.latchSteppedForFrame = s.frameDecodeCount;
                const next = stepUploadLatch({
                    latched: s.appUploadsItsOwnFrames,
                    inStep: s.uploadsInStepWithCopy,
                    framesWithoutMatch: s.framesWithoutMatchingUpload,
                    lastUploadSeq: s.lastTextureUploadSeq,
                }, {
                    uploadSeq: d3d9TextureUploadSeq(),
                    hasLockTarget: !!lockedTexture,
                    msSinceCopy: performance.now() - s.lastCopyAtMs,
                });
                s.appUploadsItsOwnFrames = next.latched;
                s.uploadsInStepWithCopy = next.inStep;
                s.framesWithoutMatchingUpload = next.framesWithoutMatch;
                s.lastTextureUploadSeq = next.lastUploadSeq;
            }
            return {
                kind: "app_buffer",
                valid: !gpuPresenter || !!resolvedSurface || !!lockedTexture || s.appUploadsItsOwnFrames,
                // ALWAYS a string: the hint is merged field-by-field into the session, so an
                // absent note leaves the previous one standing and the state then explains
                // this decision with the reason for an older one.
                note: !gpuPresenter ? "no gpu presenter"
                    : resolvedSurface ? "resolved bitmap texture"
                    : lockedTexture ? "d3d9 lock staging buffer"
                    : s.appUploadsItsOwnFrames ? "app uploads in step with the copy"
                    // Both halves: how far the cadence got, and how long it has been getting
                    // nowhere. A detector that has never once matched reads exactly like one
                    // that is merely mid-cadence unless the second number is printed too.
                    : `no resolvable sink: uploadsInStep=${s.uploadsInStepWithCopy}/${UPLOAD_CADENCE_FRAMES}`
                        + ` framesWithoutMatch=${s.framesWithoutMatchingUpload}`,
                surfacePtr: s.destPtr || undefined,
                pitch: s.destPitch || lockedTexture?.pitch || undefined,
                width: resolvedSurface?.width ?? lockedTexture?.width ?? s.width,
                height: resolvedSurface?.height ?? lockedTexture?.height ?? s.height,
            };
        }
        return { kind: "none", valid: false };
    }

    /**
     * Put the frame just decoded into the frame buffers, the way Bink does: it writes the set
     * FrameNum does not name and then turns FrameNum to it, so the previous picture stays
     * whole. A set without a Y buffer is skipped — a one-frame clip has only the first.
     * FrameNum turns with every frame, also when nobody looks at the planes: titles count along.
     */
    private fillFrameBuffers(s: BinkSession): void {
        const bfb = s.frameBuffers;
        if (!bfb) return;
        const shown = this.showsFrameBuffers(s), bgra = shown ? videoEngine.getFrameBgra(s.engineHandle) : null;
        if (shown && !bgra) return;
        const m = this.getMemory();
        if (!this.validateWritableSpan(bfb, BINKFRAMEBUFFERS_SIZE)) return this.reportFrameBufferFault(s, "the set itself", bfb);

        const g = binkPlaneGeometry(s.width, s.height);
        const plane = (set: number, p: BinkPlane): BinkPlaneTarget | null => {
            const o = bfb + planeOffset(set, p);
            const ptr = this.readU32(m, o + 4);
            return ptr ? { ptr, pitch: this.readU32(m, o + 8) } : null;
        };
        const current = this.readU32(m, bfb + BFB.FrameNum) & 1;
        const set = plane(current ^ 1, BinkPlane.Y) ? current ^ 1 : current;
        const y = plane(set, BinkPlane.Y);
        if (!y) return;
        if (bgra) {
            const cR = plane(set, BinkPlane.cR), cB = plane(set, BinkPlane.cB);
            const a = s.openFlags & BINK_OPEN_ALPHA ? plane(set, BinkPlane.A) : null;
            for (const [t, w, h] of [[y, g.yWidth, g.yHeight], [a, g.yWidth, g.yHeight],
                [cR, g.cWidth, g.cHeight], [cB, g.cWidth, g.cHeight]] as const) {
                if (t && (t.pitch < w || !this.validateWritableSpan(t.ptr, binkPlaneBytes(t, w, h)))) {
                    return this.reportFrameBufferFault(s, `a ${w}x${h} plane with pitch ${t.pitch}`, t.ptr);
                }
            }
            bgraToBinkPlanes(bgra, s.width, s.height, m, { y, cR, cB, a }, g);
        }
        this.writeU32(m, bfb + BFB.FrameNum, set);
    }

    private reportFrameBufferFault(s: BinkSession, what: string, ptr: number): void {
        if (s.frameBuffersFault) return;
        s.frameBuffersFault = true;
        Logger.warn(LogCategory.SYSTEM,
            `[BINK] frame buffers of 0x${s.guestPtr.toString(16)}: ${what} at 0x${ptr.toString(16)} is not writable`);
    }

    private buildFrameViews(s: BinkSession): VideoFrameViews {
        const pal8 = videoEngine.getFramePal8(s.engineHandle);
        return {
            width: s.width,
            height: s.height,
            frameIndex: s.frameDecodeCount,
            frameDurationMs: s.fps > 0 ? 1000 / s.fps : 66,
            decodedAtMs: performance.now(),
            bgra: videoEngine.getFrameBgra(s.engineHandle),
            rgb565: videoEngine.getFrameRgb565(s.engineHandle),
            pal8Indices: pal8?.indices ?? null,
            paletteBgra: pal8?.palette ?? null,
        };
    }

    /**
     * BinkBufferBlit: copy the buffer's dirty rects into the DirectDraw primary at the
     * SetOffset position and present it, as Bink's own DirectDraw blitter does. With no
     * primary the sessions drawing into this buffer stay on the video plane.
     */
    private blitBinkBuffer(buf: BinkBufferSession, rectsPtr: number, count: number): void {
        const state = this.binkBufferPrimary(buf);
        if (!state || surfaceHasActiveWriteLease(state)) return;
        const mem = Mem.getView();
        if (!mem) return;
        const rects: BinkRect[] = [];
        if (rectsPtr && count > 0 && isValidAddress(mem, rectsPtr, count * 16, "r")) {
            for (let i = 0; i < count; i++) {
                const p = rectsPtr + i * 16;
                rects.push({ left: this.readU32(mem, p) | 0, top: this.readU32(mem, p + 4) | 0,
                    width: this.readU32(mem, p + 8) | 0, height: this.readU32(mem, p + 12) | 0 });
            }
        } else {
            rects.push({ left: 0, top: 0, width: buf.width, height: buf.height });
        }
        const srcBytes = buf.pitch * buf.height;
        const dstBytes = state.pitch * state.height;
        if (!isValidAddress(mem, buf.pixels, srcBytes, "r") || !isValidAddress(mem, state.surfacePtr, dstBytes, "rw")) return;
        const dirty = blitBinkRects(
            mem.subarray(buf.pixels, buf.pixels + srcBytes), buf.pitch, buf.width, buf.height,
            mem.subarray(state.surfacePtr, state.surfacePtr + dstBytes), state.pitch, state.width, state.height,
            buf.bytesPerPixel, rects, buf.destX, buf.destY);
        if (!dirty) return;
        state.surfaceEverWritten = true;
        state.writeGeneration++;
        if (isRenderSurface(state)) {
            setAuthorityCpu(state);
            state.rgbaScratch = undefined;
            state.rgbaScratchVersion = undefined;
            unionSurfaceDirtyRegion(state, dirty);
        }
        for (const s of this.sessions.values()) {
            if (this.binkBufferAt(s.destPtr) === buf) s.explicitDdrawSurface = state;
        }
        const presenter = System.getInstance().ddrawContext?.presenter;
        if (presenter) void presenter.present(state, this.getMemory(), { throttle: false });
    }

    private submitExplicitDdrawSink(s: BinkSession): boolean {
        const state = s.explicitDdrawSurface;
        if (!state?.surfacePtr) return false;
        const ddrawCtx = System.getInstance().ddrawContext;
        if (!ddrawCtx?.presenter) return false;
        if (isRenderSurface(state)) {
            setAuthorityCpu(state);
        }
        void ddrawCtx.presenter.present(state, this.getMemory(), { throttle: false });
        return true;
    }

    /**
     * Derive absolute audio playback time (ms) from the ring buffer's play cursor.
     * Detects wraps by checking if cursor jumped backward by more than half the buffer.
     */
    private _getAudioTimeMs(s: BinkSession): number {
        if (!s.audioCtrl) return -1;

        const ctrl = s.audioCtrl;
        const state = Atomics.load(ctrl, CTRL_STATE);
        if (state !== STATE_PLAYING) return -1;

        const playCursor = Atomics.load(ctrl, CTRL_PLAY_CURSOR);
        const bufferBytes = Atomics.load(ctrl, CTRL_BUFFER_BYTES);
        const blockAlign = Atomics.load(ctrl, CTRL_BLOCK_ALIGN);
        const sampleRate = Atomics.load(ctrl, CTRL_SAMPLE_RATE);

        if (blockAlign <= 0 || sampleRate <= 0 || bufferBytes <= 0) return -1;

        // Detect wrap: cursor jumped backward by more than half the buffer
        if (playCursor < s.lastPlayCursor - bufferBytes / 2) {
            s.audioWrapCount++;
        }
        s.lastPlayCursor = playCursor;

        const totalBytesPlayed = s.audioWrapCount * bufferBytes + playCursor;
        return (totalBytesPlayed / blockAlign / sampleRate) * 1000;
    }

    /**
     * Decode one frame and update session state.
     * DDraw Blt/BltFast handles all presentation — game controls position and order.
     */
    private _decodeFrame(s: BinkSession, bink: number): void {
        if (s.engineHandle < 0) return;
        const startedMs = performance.now();
        const ok = videoEngine.doFrame(s.engineHandle);
        s.lastFrameMs = performance.now();
        s.frameDecodeCount++;
        if (s.fps > 0) stepBinkWallClock(s, 1000 / s.fps);
        if (ok) s.realtime.push(s.lastFrameMs, s.lastFrameMs - startedMs);

        // Set audio baseline on first frame with active audio
        if (s.audioBaselineMs < 0 && s.audioCtrl) {
            const t = this._getAudioTimeMs(s);
            if (t >= 0) s.audioBaselineMs = t;
        }

        const L = this.layout;
        if (!ok) {
            s.eof = true;
            const m = this.getMemory();
            const frames = this.readU32(m, bink + L.frames);
            this.writeU32(m, bink + L.frameNum, frames);
            console.log(`[BINK] BinkDoFrame(0x${bink.toString(16)}): EOF (set FrameNum=${frames})`);
        } else {
            // Publish one whole-frame dirty rect (BINKRECT {Left,Top,Width,Height}) plus
            // NumRects. Games call BinkGetRects and blit exactly this region — left zero,
            // they blit a 0x0 area and the video is invisible.
            const m = this.getMemory();
            this.writeU32(m, bink + L.frameRects + 0, 0);
            this.writeU32(m, bink + L.frameRects + 4, 0);
            this.writeU32(m, bink + L.frameRects + 8, s.width);
            this.writeU32(m, bink + L.frameRects + 12, s.height);
            this.writeU32(m, bink + L.numRects, 1);
            if (L.frameChangePercent !== null) this.writeU32(m, bink + L.frameChangePercent, 100);
        }
    }

    /**
     * Zero out the dirty-rect fields written by _decodeFrame so the game sees
     * no changed region and skips the blit — the video-off equivalent of
     * "nothing decoded this frame".
     */
    private clearBinkDirtyRects(bink: number): void {
        const m = this.getMemory();
        const L = this.layout;
        this.writeU32(m, bink + L.frameRects + 0, 0);
        this.writeU32(m, bink + L.frameRects + 4, 0);
        this.writeU32(m, bink + L.frameRects + 8, 0);
        this.writeU32(m, bink + L.frameRects + 12, 0);
        this.writeU32(m, bink + L.numRects, 0);
        if (L.frameChangePercent !== null) this.writeU32(m, bink + L.frameChangePercent, 0);
    }

    /**
     * Sync the native-ABI compat fields in the guest HBINK struct that real
     * Bink sets when BinkSetVideoOnOff / BinkSetIOSize change state: bit 0x20000
     * of OpenFlags is the video-disabled flag. Games that read it directly (e.g.
     * to decide whether to call CopyToBuffer) then see the right value.
     */
    private writeBinkCompatState(bink: number, s: BinkSession): void {
        const m = this.getMemory();
        let flags = this.readU32(m, bink + this.layout.openFlags);
        const VIDEO_OFF_FLAG = 0x00020000;
        if (s.videoOn) {
            flags &= ~VIDEO_OFF_FLAG;
        } else {
            flags |= VIDEO_OFF_FLAG;
        }
        this.writeU32(m, bink + this.layout.openFlags, flags);
    }

    private readCString(mem: Uint8Array, ptr: number, maxLen = 520): string {
        return readAnsiFromGuest(mem, ptr, maxLen);
    }

    /** Read a complete file from VFS into a Uint8Array. */
    private async readVfsFile(path: string): Promise<Uint8Array | null> {
        try {
            const vfs  = System.getInstance().fileSystem;
            const size = vfs.getFileSize(path);
            if (size <= 0) {
                Logger.warn(LogCategory.SYSTEM, `[BinkW32] readVfsFile("${path}"): size=${size}`);
                return null;
            }
            const LIMIT_BYTES = 256 * 1024 * 1024; // 256 MB cap
            if (size > LIMIT_BYTES) {
                Logger.warn(LogCategory.SYSTEM,
                    `[BinkW32] readVfsFile("${path}"): size ${size} exceeds ${LIMIT_BYTES} limit, skipping`);
                return null;
            }
            const GENERIC_READ = 0x80000000;
            const OPEN_EXISTING = 3;
            const handle = await vfs.open(path, GENERIC_READ, OPEN_EXISTING);
            if (!handle) {
                Logger.warn(LogCategory.SYSTEM, `[BinkW32] readVfsFile("${path}"): open failed`);
                return null;
            }
            const data = await vfs.read(handle, size);
            return data;
        } catch (e) {
            Logger.error(LogCategory.SYSTEM, `[BinkW32] readVfsFile("${path}") error: ${e}`);
            return null;
        }
    }

    /** A Bink stream inside a file: its header says how long it is. */
    private async readStreamAt(path: string, start: number, label: string): Promise<Uint8Array | null> {
        const vfs = System.getInstance().fileSystem;
        // A handle of our own, because a prefetch or a buffer of the program's may stand somewhere else.
        const handle = await vfs.open(path, 0x80000000 /* GENERIC_READ */, 3 /* OPEN_EXISTING */);
        if (!handle) {
            Logger.warn(LogCategory.SYSTEM, `BinkOpen(${label}): failed to open fresh handle`);
            return null;
        }
        vfs.setPosition(handle, start, 0);
        const header = await vfs.read(handle, 8);
        const sig = String.fromCharCode(...header.subarray(0, 3));
        if (header.length < 8 || sig !== "BIK") {
            Logger.warn(LogCategory.SYSTEM, `BinkOpen(${label}): bad signature "${sig}" at offset ${start}`);
            return null;
        }
        const size = (header[4]! | header[5]! << 8 | header[6]! << 16 | header[7]! << 24) >>> 0;
        const rest = await vfs.read(handle, size);
        if (!rest || rest.length === 0) {
            Logger.warn(LogCategory.SYSTEM, `BinkOpen(${label}): read stalled at 8/${size + 8} bytes`);
            return null;
        }
        const bytes = new Uint8Array(size + 8);
        bytes.set(header);
        bytes.set(rest, 8);
        return bytes;
    }

    private usesFileHandle(nameOrHandle: number, flags: number): boolean {
        // Older SDKs used a different bit for BINKFILEHANDLE. The bit was reused by
        // later SDKs, so require a live file handle before treating it as the old ABI.
        return (flags & BINK_FILE_HANDLE) !== 0 ||
            ((flags & BINK_LEGACY_FILE_HANDLE) !== 0 &&
                !!System.getInstance().resourceProvider.getFileHandle(nameOrHandle)?.vfsHandle);
    }

    /**
     * Read `count` bytes of a VFS file — enough for a container header, without
     * pulling a 100 MB clip into memory to learn its dimensions.
     */
    private async readVfsHeader(path: string, count: number, start: number): Promise<Uint8Array | null> {
        try {
            const vfs = System.getInstance().fileSystem;
            if (vfs.getFileSize(path) < start + count) return null;
            const handle = await vfs.open(path, 0x80000000 /* GENERIC_READ */, 3 /* OPEN_EXISTING */);
            if (!handle) return null;
            if (start) vfs.setPosition(handle, start, 0);
            const data = await vfs.read(handle, count);
            return data.length >= count ? data : null;
        } catch (e) {
            Logger.error(LogCategory.SYSTEM, `[BinkW32] readVfsHeader("${path}") error: ${e}`);
            return null;
        }
    }

    /**
     * skipVideo's BinkOpen: a real, already-finished stream.
     *
     * The file still has to EXIST and still has to be Bink — skipping playback is not a
     * licence to answer for a clip the bundle does not carry, and a guest that handles a
     * genuinely missing video must keep seeing that. What it gets instead of decoded
     * frames is a finished one-frame clip. FrameNum already equals Frames for callers
     * that poll HBINK; BinkGetSummary also reports one frame for callers that count
     * frames themselves. Advertising the original duration can otherwise make a
     * guest repeatedly render and present a movie that has already been skipped.
     *
     * Dimensions come from the 44-byte Bink header rather than being invented: a guest
     * sizes its video panel from HBINK before the first frame.
     */
    private async openSkippedBink(mem: Uint8Array, namePtr: number, flags: number, options: BinkOpenOptions): Promise<number> {
        await this.ensureLayout();
        const isFileHandle = this.usesFileHandle(namePtr, flags);

        let header: Uint8Array | null = null;
        let label: string;
        if (isFileHandle) {
            const sys = System.getInstance();
            const wrapper = sys.resourceProvider.getFileHandle(namePtr);
            if (!wrapper || !wrapper.vfsHandle) return 0;
            label = `HANDLE=0x${namePtr.toString(16)} (${wrapper.vfsHandle.path})`;
            const vfs = sys.fileSystem;
            // Duplicate the actual VFS handle rather than reopening by path. The path can
            // resolve to a different overlay/archive member after the guest has advanced the
            // original handle, while Win32 DuplicateHandle preserves the backing object and
            // starts the duplicate at the requested cursor.
            const temp = vfs.duplicateHandle(wrapper.vfsHandle, options.fileOffset ?? vfs.tell(wrapper.vfsHandle));
            const data = await vfs.read(temp, BINK_HEADER_BYTES);
            header = data.length >= BINK_HEADER_BYTES ? data : null;
        } else {
            const rawName = this.readCString(mem, namePtr);
            if (!rawName) return 0;
            label = `"${rawName}"`;
            header = await this.readVfsHeader(rawName, BINK_HEADER_BYTES, options.fileOffset ?? 0);
        }

        const parsed = header && parseBinkHeader(header);
        if (!parsed) {
            Logger.warn(LogCategory.SYSTEM,
                `BinkOpen(${label}): skipVideo, but the file is missing or not Bink — failing the open honestly`);
            return 0;
        }

        const { width, height, frames: sourceFrames, frameRateDiv } = parsed;
        const frames = 1;
        const frameRate = parsed.frameRate || 1;
        const fps = parsed.frameRate / frameRateDiv;
        const openFlags = binkOpenFlags(flags, parsed.videoFlags);

        const L = this.layout;
        const guestPtr = this.process.memory.alloc(BINK_HANDLE_SIZE);
        const m = this.getMemory();
        m.fill(0, guestPtr, guestPtr + BINK_HANDLE_SIZE);
        this.writeU32(m, guestPtr + L.width, width);
        this.writeU32(m, guestPtr + L.height, height);
        if (L.widthAlt !== null) this.writeU32(m, guestPtr + L.widthAlt, width);
        if (L.heightAlt !== null) this.writeU32(m, guestPtr + L.heightAlt, height);
        this.writeU32(m, guestPtr + L.frames, frames);
        // Already at the end — this is what makes the skip a COMPLETION, not a failure.
        this.writeU32(m, guestPtr + L.frameNum, frames);
        if (L.lastFrameNum !== null) this.writeU32(m, guestPtr + L.lastFrameNum, frames);
        this.writeU32(m, guestPtr + L.frameRate, frameRate);
        this.writeU32(m, guestPtr + L.frameRateDiv, frameRateDiv);
        this.writeU32(m, guestPtr + L.openFlags, openFlags);
        if (L.numTracks !== null) this.writeU32(m, guestPtr + L.numTracks, parsed.audioTracks);

        const session: BinkSession = {
            guestPtr, engineHandle: -1,
            width, height, frameCount: frames, fps,
            lastFrameMs: 0, paused: false, pausedAtMs: 0, loggedCopy: false, eof: true,
            audioCtrl: null, lastPlayCursor: 0,
            audioWrapCount: 0, audioBaselineMs: -1, wallBaselineMs: -1,
            frameDecodeCount: 0,
            destPtr: 0, destPitch: 0, destHeight: 0, destX: 0, destY: 0, destBpp: 0,
            explicitDdrawSurface: null, explicitGlideSurfacePtr: 0,
            d3d9LockTarget: null, lastTextureUploadSeq: -1, appUploadsItsOwnFrames: false,
            uploadsInStepWithCopy: 0, framesWithoutMatchingUpload: 0, latchSteppedForFrame: -1,
            lastCopyAtMs: 0,
            hasBufferApiHint: false, hasPointerFault: false,
            videoOn: false,
            tracks: [], sound: newBinkSound(parsed.audioTracks ? [0] : []),
            ioSize: options.ioSize,
            frameRate, frameRateDiv, openFlags,
            frameBuffers: 0, ownFrameBuffers: 0, copiedFrame: -Infinity, frameBuffersFault: false, frameIndex: null, ioSuspended: 0,
            realtime: new BinkRealtimeRing(fps > 0 ? 1000 / fps : 1, fps),
        };
        if (!this.openFrameBuffers(session)) {
            this.process.memory.free(guestPtr);
            return 0;
        }
        this.sessions.set(guestPtr, session);
        Logger.log(LogCategory.SYSTEM,
            `BinkOpen(${label}) → 0x${guestPtr.toString(16)} SKIPPED as a finished stream ` +
            `(${width}×${height}, ${sourceFrames} source frames)`);
        return guestPtr;
    }

    /**
     * Resolve everything that depends on WHICH binkw32.dll the bundle ships, before the
     * guest can observe any of it.
     *
     * Must be awaited before the executable's imports are bound: {@link resolveCallAbi}
     * fixes a RET N that gets emitted into guest code at stub-generation time, and a
     * correction after that cannot reach a stub the guest already holds. The struct
     * layout would tolerate being late; keeping both on one read of one file is what
     * stops the two answers coming from different sources.
     */
    async prepareForBundle(): Promise<void> {
        // Re-resolve per load: this module instance outlives a game switch, and carrying
        // one title's Bink generation into the next is the same wrong answer, silently.
        this.buildResolution = null;
        await this.ensureLayout();
    }

    /**
     * Resolve the SDK release the bundle ships, and with it everything the guest can
     * observe about Bink: where it reads Frames/FrameNum/dirty rects, and how many bytes
     * `_BinkSetVolume@8` pops. We stand in for that DLL, so its release — not the .bik
     * file — decides both.
     */
    private async ensureLayout(): Promise<void> {
        if (!this.buildResolution) this.buildResolution = this.resolveBuild();
        await this.buildResolution;
    }

    private async resolveBuild(): Promise<void> {
        const path = System.getInstance().process?.loader?.findDllPath("binkw32");
        if (!path) {
            Logger.warn(LogCategory.SYSTEM,
                `[BinkW32] binkw32.dll not found in the bundle — assuming Bink ${this.layout.id} struct ` +
                `layout and the decorated ${BINK_SET_VOLUME_DECORATED_POPS}-byte BinkSetVolume cleanup. ` +
                `A title on the 1.5+ ABI drifts its stack by 4 bytes per call.`);
            return;
        }
        const image = await this.readVfsFile(path);
        const version = image ? readPeVersionString(image, "FileVersion") : null;
        // StringFileInfo is localizable text a build may omit; VS_FIXEDFILEINFO is the
        // binary version every versioned image carries.
        const fixed = image ? readPeFixedFileVersion(image) : null;
        const build = selectBinkBuild(version)
            ?? (fixed ? binkBuildFor(fixed.major, fixed.minor) : null);
        // The export's own RET is evidence about THIS build, independent of the table.
        const observedPops = image
            ? readStdcallRetBytes(image, BINK_SET_VOLUME_EXPORT)
            : null;

        if (!build) {
            Logger.error(LogCategory.SYSTEM,
                `[BinkW32] ${path}: no readable version (FileVersion="${version ?? ""}", no VS_FIXEDFILEINFO) — ` +
                `GUESSING HBINK layout ${this.layout.id}. If this DLL is 0.8x, Frames/FrameNum land 8 bytes ` +
                `off and the guest's "video finished" test never fires.`);
            // The body read is the only evidence left, so it decides the ABI alone.
            this.applySetVolumePops(observedPops, path, "the export's own RET (no version)");
            return;
        }
        this.layout = build.layout;
        this.soundAbi = { ...this.soundAbi, defaultTracks: build.defaultTracks };
        Logger.log(LogCategory.SYSTEM,
            `[BinkW32] ${path}: FileVersion="${version ?? "?"}"` +
            `${fixed ? ` fixed=${fixed.major}.${fixed.minor}.${fixed.build}.${fixed.revision}` : ""}` +
            ` → Bink ${build.id} (Frames@0x${this.layout.frames.toString(16)} ` +
            `FrameNum@0x${this.layout.frameNum.toString(16)} rects@0x${this.layout.frameRects.toString(16)})`);

        // The table decides for a release we have disassembled; the body read is the
        // cross-check, and a disagreement means one of the two is wrong about a real DLL
        // — it must never pass quietly. Outside the measured releases the table is
        // interpolation, so the evidence wins and says that it did.
        if (build.measured) {
            if (observedPops !== null && observedPops !== build.setVolumePops) {
                Logger.error(LogCategory.SYSTEM,
                    `[BinkW32] ${path}: ${BINK_SET_VOLUME_EXPORT} RET ${observedPops}, but Bink ${build.id} ` +
                    `is recorded as popping ${build.setVolumePops} — the table is wrong about a shipped DLL, ` +
                    `or the return was misread. Using the table; fix bink-struct.ts.`);
            }
            this.applySetVolumePops(build.setVolumePops, path, `the Bink ${build.id} table`);
            return;
        }
        Logger.warn(LogCategory.SYSTEM,
            `[BinkW32] ${path}: Bink ${build.id} is outside the releases we have disassembled — ` +
            `${observedPops !== null
                ? `taking ${BINK_SET_VOLUME_EXPORT}'s own RET ${observedPops}`
                : `and its RET is unreadable, so falling back to ${build.setVolumePops}`}.`);
        this.applySetVolumePops(observedPops ?? build.setVolumePops, path,
            observedPops !== null ? "the export's own RET (unmeasured release)" : "an unmeasured table entry");
    }

    /** Publish the BinkSetVolume cleanup, unless it is what the descriptor already declares. */
    private applySetVolumePops(pops: number | null, path: string, source: string): void {
        if (pops === null) {
            Logger.warn(LogCategory.SYSTEM,
                `[BinkW32] ${path}: ${BINK_SET_VOLUME_EXPORT}'s cleanup is unknown — keeping the decorated ` +
                `${BINK_SET_VOLUME_DECORATED_POPS} bytes. A 1.5+ caller pushes 12 and drifts by 4.`);
            return;
        }
        this.soundAbi = { ...this.soundAbi, volumeTakesTrack: pops > BINK_SET_VOLUME_DECORATED_POPS };
        if (pops === BINK_SET_VOLUME_DECORATED_POPS) return;
        APIRegistry.getInstance().overrideStackCleanupBytes("binkw32", BINK_SET_VOLUME_EXPORT, pops);
        Logger.log(LogCategory.SYSTEM,
            `[BinkW32] ${path}: ${BINK_SET_VOLUME_EXPORT} pops ${pops} (not the decorated ` +
            `${BINK_SET_VOLUME_DECORATED_POPS}), per ${source} — stub cleanup overridden`);
    }

    captureSavestate(): BinkW32State {
        if (this.sessions.size > 0) throw new Error(`binkw32: ${this.sessions.size} open Bink file(s) are not part of a v1 savestate`);
        if (this.binkBuffers.size > 0) throw new Error(`binkw32: ${this.binkBuffers.size} open BinkBuffer(s) are not part of a v1 savestate`);
        return {
            lastSurfaceBpp: this.lastSurfaceBpp, ddPrimary: this.ddPrimary, pendingIoSize: this.pendingIoSize,
            asyncThreads: this.asyncThreads, asyncStops: this.asyncStops, soundTracks: this.soundTracks,
        };
    }

    restoreSavestate(s: BinkW32State): void {
        this.sessions.clear();
        this.binkBuffers.clear();
        this.apiCallLog.clear();
        this.errorPtr = 0;
        this.layout = BINK_LAYOUT_DEFAULT;
        this.buildResolution = null;
        this.lastSurfaceBpp = s.lastSurfaceBpp;
        this.ddPrimary = s.ddPrimary;
        this.pendingIoSize = s.pendingIoSize;
        this.asyncThreads = s.asyncThreads;
        this.asyncStops = s.asyncStops;
        this.soundAbi = DEFAULT_SOUND_ABI;
        this.soundTracks = s.soundTracks;
    }

    registerSavestate(): () => void {
        const withoutTracks = (saved: SaveValue): SaveValue => ({ ...saved as Record<string, SaveValue>, soundTracks: null });
        const withoutThreads = (saved: SaveValue): SaveValue => withoutTracks({ ...saved as Record<string, SaveValue>, asyncThreads: 0, asyncStops: 0 });
        return savestateParticipants.add({
            id: 'binkw32', version: 4, order: 73, covers: ['binkw32'], schema: BINKW32_SCHEMA as unknown as SaveValue,
            migrations: {
                1: { schemaHash: 'c59f0330c1e29a8c', migrate: withoutThreads },
                2: { schemaHash: '9634e147729ad3c9', migrate: withoutThreads },
                3: { schemaHash: 'f85a93f1c5e94ea5', migrate: withoutTracks },
            },
            capture: () => {
                try {
                    return this.captureSavestate() as unknown as SaveValue;
                } catch (e) {
                    throw e instanceof CaptureRefusal ? e : new CaptureRefusal(e instanceof Error ? e.message : String(e));
                }
            },
            restore: (saved) => this.restoreSavestate(saved as unknown as BinkW32State),
        });
    }

    initialize(process: Process): void {
        if (savestatesEnabled()) this.registerSavestate();
        this.process = process;

        // BinkSetSoundSystem — no-op (we handle audio directly via SAB)
        this.exports["_BinkSetSoundSystem@8"] = (_ctx, _mem, args) => {
            console.log(`[BINK] BinkSetSoundSystem(callback=0x${args[0].toString(16)}, param=0x${args[1].toString(16)})`);
            return 1;
        };

        // BinkOpenMiles(HDIGDRIVER driver) — Miles Sound System audio init for Bink, no-op
        this.exports["_BinkOpenMiles@4"] = (_ctx, _mem, args) => {
            console.log(`[BINK] BinkOpenMiles(driver=0x${args[0].toString(16)}) - no-op`);
            return 1;
        };

        // BinkGetSummary(HBINK bink, BINKSUMMARY* summary) — fill from session data
        // BINKSUMMARY layout (40 bytes):
        //   +0x00  Width          +0x04  Height
        //   +0x08  TotalTime(ms)  +0x0C  FileFrameRate
        //   +0x10  FileFrameRateDiv +0x14  FrameRate
        //   +0x18  FrameRateDiv   +0x1C  TotalOpenedFrames
        //   +0x20  TotalFrames    +0x24  TotalPlayedFrames
        //   +0x28  SkippedFrames  +0x2C  ...padding...
        this.exports["_BinkGetSummary@8"] = (_ctx, mem, args) => {
            const bink    = args[0];
            const sumPtr  = args[1];
            console.log(`[BINK] BinkGetSummary(bink=0x${bink.toString(16)}, out=0x${sumPtr.toString(16)})`);
            if (!sumPtr) return 0;
            // Zero the struct first
            mem.fill(0, sumPtr, sumPtr + 80);
            const s = this.sessions.get(bink);
            if (s) {
                const v = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                const totalTimeMs = Math.round(s.frameCount * 1000 * s.frameRateDiv / s.frameRate);
                v.setUint32(sumPtr + 0x00, s.width, true);
                v.setUint32(sumPtr + 0x04, s.height, true);
                v.setUint32(sumPtr + 0x08, totalTimeMs, true);
                v.setUint32(sumPtr + 0x0C, s.frameRate, true);    // FileFrameRate
                v.setUint32(sumPtr + 0x10, s.frameRateDiv, true); // FileFrameRateDiv
                v.setUint32(sumPtr + 0x14, s.frameRate, true);    // FrameRate (games divide by it)
                v.setUint32(sumPtr + 0x18, s.frameRateDiv, true); // FrameRateDiv
                v.setUint32(sumPtr + 0x20, s.frameCount, true);   // TotalFrames
            }
            return 0;
        };

        // BinkGetRects(HBINK bink, DWORD flags) → number of dirty rects
        // Return 1 = "whole frame is dirty" so the game proceeds to copy.
        // The game may read rect data from the HBINK struct; we don't fill
        // that in, but most games just check (numRects > 0) then call
        // BinkCopyToBuffer for the full frame.
        this.exports["_BinkGetRects@8"] = (_ctx, _mem, args) => {
            const bink = args[0];
            const s = this.sessions.get(bink);
            if (!s || s.eof || !s.videoOn) {
                if (s) this.clearBinkDirtyRects(bink);
                return 0;
            }
            return 1;
        };

        // BinkSetSoundTrack, BinkSetVolume and BinkSetPan got a parameter between 1.1 and 1.5: a
        // list instead of one track, and the track that the volume or the pan is for. Both
        // forms ship, each under its own decoration.
        this.exports["_BinkSetSoundTrack@4"] = (_ctx, _mem, args) => {
            this.soundTracks = [args[0]! >>> 0];
            return 0;
        };
        this.exports["_BinkSetSoundTrack@8"] = (_ctx, _mem, args) => {
            this.soundTracks = readTrackList(args[1]! >>> 0, Math.min(MAX_SELECTED_TRACKS, args[0]! >>> 0));
            return 0;
        };

        const changeSound = (bink: number, track: number | null, change: Partial<Pick<BinkTrackSound, "volume" | "pan">>): number => {
            const s = this.sessions.get(bink);
            if (s) changeBinkTracks(s.sound, track, change);
            return 0;
        };
        this.exports["_BinkSetVolume@12"] = (_ctx, _mem, args) => changeSound(args[0]!, args[1]! >>> 0, { volume: args[2]! | 0 });
        this.exports["_BinkSetVolume@8"] = (_ctx, _mem, args) => this.soundAbi.volumeTakesTrack
            ? changeSound(args[0]!, args[1]! >>> 0, { volume: args[2]! | 0 })
            : changeSound(args[0]!, null, { volume: args[1]! | 0 });
        this.exports["_BinkSetPan@12"] = (_ctx, _mem, args) => changeSound(args[0]!, args[1]! >>> 0, { pan: args[2]! | 0 });
        this.exports["_BinkSetPan@8"] = (_ctx, _mem, args) => changeSound(args[0]!, null, { pan: args[1]! | 0 });

        // BinkGetTrackID, -Type and -MaxSize(HBINK, index): what the file says about its index-th track.
        const trackField = (field: keyof BinkTrack): ThunkImplementation => (_ctx, _mem, args) =>
            this.sessions.get(args[0]!)?.tracks[args[1]! >>> 0]?.[field] ?? 0;
        this.exports["_BinkGetTrackID@8"] = trackField("id");
        this.exports["_BinkGetTrackType@8"] = trackField("type");
        this.exports["_BinkGetTrackMaxSize@8"] = trackField("maxSize");

        // BinkPause(HBINK, pause) → pause. The sound stands still with the picture.
        this.exports["_BinkPause@8"] = (_ctx, _mem, args) => {
            const bink = args[0];
            const pause = args[1];
            const s = this.sessions.get(bink);
            console.log(`[BINK] BinkPause(bink=0x${bink.toString(16)}, pause=${pause})`);
            if (!s) return 0;
            if (s.paused !== (pause !== 0)) {
                s.paused = pause !== 0;
                if (s.paused) s.pausedAtMs = performance.now();
                else resumeBinkPacing(s, performance.now() - s.pausedAtMs);
                videoEngine.setAudioPaused(s.engineHandle, s.paused);
            }
            return pause;
        };

        // BinkSetSoundOnOff(HBINK, on) → whether the sound is on now. The ring keeps running
        // when it is off, because the movie takes its time from it.
        this.exports["_BinkSetSoundOnOff@8"] = (_ctx, _mem, args) => {
            const on = args[1]! >>> 0, sound = this.sessions.get(args[0]!)?.sound;
            if (!sound?.tracks.length) return 0;
            if (on <= 1) {
                sound.on = on === 1;
                applyBinkSound(sound);
            }
            return sound.on ? 1 : 0;
        };

        // BinkSetVideoOnOff(HBINK bink, int onoff) → previous onoff value
        // Mutes only the video presentation path (dirty rects, CopyToBuffer,
        // videoRouting).  Decoding and audio/timing continue so sync stays intact.
        // Returns the previous state so callers can save/restore it.
        this.exports["_BinkSetVideoOnOff@8"] = (_ctx, _mem, args) => {
            const bink = args[0];
            const on   = args[1] !== 0;
            const s    = this.sessions.get(bink);

            if (!s) {
                Logger.warn(LogCategory.SYSTEM, `[BinkW32] BinkSetVideoOnOff(bink=0x${bink.toString(16)}, on=${args[1]}) — unknown handle`);
                return 0;
            }

            const previous = s.videoOn ? 1 : 0;
            s.videoOn = on;
            this.writeBinkCompatState(bink, s);

            if (!on) {
                // Clear dirty rects immediately so the game sees nothing to blit.
                this.clearBinkDirtyRects(bink);
            }

            Logger.verbose(LogCategory.SYSTEM, `[BinkW32] BinkSetVideoOnOff(bink=0x${bink.toString(16)}, on=${on ? 1 : 0}) prev=${previous}`);
            return previous;
        };

        // BinkSetIOSize(int iosize) — global read-ahead buffer size hint.
        // Native Bink uses this to size its streaming ring buffer before open.
        // We store it as a pending value; BinkOpen picks it up into the session.
        this.exports["_BinkSetIOSize@4"] = (_ctx, _mem, args) => {
            this.pendingIoSize = args[0] >>> 0;
            Logger.verbose(LogCategory.SYSTEM, `[BinkW32] BinkSetIOSize(${this.pendingIoSize})`);
            return 0;
        };

        // BinkSetMemory — no-op (we use our own allocator)
        this.exports["_BinkSetMemory@8"] = (_ctx, _mem, args) => {
            console.log(`[BINK] BinkSetMemory(alloc=0x${args[0].toString(16)}, free=0x${args[1].toString(16)})`);
            return 0;
        };

        // в”Ђв”Ђ BinkOpen(const char* name, DWORD flags) → HBINK в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
        const openBink = async (mem: Uint8Array, namePtr: number, flags: number, options: BinkOpenOptions): Promise<number> => {
            // skipVideo must preserve the successful-open contract: a NULL HBINK would route
            // the guest through an error path, while an already-complete stream lets normal
            // completion handling run without exposing a decodable video frame.
            if (EmulatorConfig.getInstance().skipVideo) {
                return await this.openSkippedBink(mem, namePtr, flags, options);
            }

            await this.ensureLayout();

            const isFileHandle = this.usesFileHandle(namePtr, flags);

            let bytes: Uint8Array | null = null;
            let label: string;
            let soundName: string;

            if (isFileHandle) {
                console.log(`[BINK] BinkOpen(HANDLE=0x${namePtr.toString(16)}, flags=0x${flags.toString(16)}) ← BINKFILEHANDLE`);
                // Resolve Win32 file handle → read Bink stream at current position
                const sys = System.getInstance();
                const wrapper = sys.resourceProvider.getFileHandle(namePtr);
                if (!wrapper || !wrapper.vfsHandle) {
                    Logger.warn(LogCategory.SYSTEM,
                        `BinkOpen: HANDLE 0x${namePtr.toString(16)} not found in resource table`);
                    return 0;
                }
                const { vfsHandle } = wrapper, filePath = vfsHandle.path;
                const startPos = options.fileOffset ?? sys.fileSystem.tell(vfsHandle);
                label = `HANDLE=0x${namePtr.toString(16)} (${filePath}@${startPos})`;
                soundName = `${filePath}@${startPos}`;

                bytes = await this.readStreamAt(filePath, startPos, label);
                if (!bytes) return 0;

                // Advance the game's handle past the Bink data (real Bink library does this)
                sys.fileSystem.setPosition(vfsHandle, startPos + bytes.length, 0);
            } else {
                const namePreview = namePtr ? this.readCString(mem, namePtr) : "(null)";
                console.log(`[BINK] BinkOpen("${namePreview}", flags=0x${flags.toString(16)})`);
                if (!namePtr) return 0;
                const rawName = this.readCString(mem, namePtr);
                label = `"${rawName}"`;
                soundName = rawName;

                if (!rawName) {
                    Logger.warn(LogCategory.SYSTEM, `BinkOpen: empty filename`);
                    return 0;
                }

                Logger.log(LogCategory.SYSTEM,
                    `BinkOpen("${rawName}", flags=0x${flags.toString(16)}) …`);
                bytes = options.fileOffset ? await this.readStreamAt(rawName, options.fileOffset, label) : await this.readVfsFile(rawName);
                if (!bytes) {
                    Logger.warn(LogCategory.SYSTEM,
                        `BinkOpen("${rawName}"): file not found, skipping video`);
                    reportSoundFailure({ api: "Bink", name: rawName }, "no such file");
                    return 0;
                }
            }

            try {
                const binkTag = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
                Logger.log(LogCategory.SYSTEM,
                    `BinkOpen(${label}): variant="${binkTag}", size=${bytes.length}`);

                const header = parseBinkHeader(bytes);
                const openFlags = binkOpenFlags(flags, header?.videoFlags ?? 0);
                const tracks = header ? readBinkTracks(bytes, header) : [];
                const trackIds = tracks.map(track => track.id);
                const played = chooseBinkTracks(trackIds, openFlags, options.tracks ?? this.soundAbi.defaultTracks);

                const engineHandle = await videoEngine.open(bytes, { api: "Bink", name: soundName }, played.map(id => trackIds.indexOf(id)));

                const info = videoEngine.getInfo(engineHandle);
                if (!info) { videoEngine.close(engineHandle); return 0; }
                // A file without a rate still needs one: the guest divides by these.
                const stated = options.frameRate ?? (header?.frameRate ? { rate: header.frameRate, div: header.frameRateDiv } : null);
                const frameRate = stated?.rate || Math.round(info.fps) || 15;
                const frameRateDiv = stated?.div ?? 1;
                const fps = options.frameRate ? frameRate / frameRateDiv : info.fps;

                /* Allocate guest BinkHandle struct */
                const L = this.layout;
                const guestPtr = process.memory.alloc(BINK_HANDLE_SIZE);
                const m = this.getMemory();
                m.fill(0, guestPtr, guestPtr + BINK_HANDLE_SIZE);
                this.writeU32(m, guestPtr + L.width, info.width);
                this.writeU32(m, guestPtr + L.height, info.height);
                if (L.widthAlt !== null) this.writeU32(m, guestPtr + L.widthAlt, info.width);
                if (L.heightAlt !== null) this.writeU32(m, guestPtr + L.heightAlt, info.height);
                this.writeU32(m, guestPtr + L.frames, info.frameCount);
                this.writeU32(m, guestPtr + L.frameNum, info.currentFrame);
                if (L.lastFrameNum !== null) this.writeU32(m, guestPtr + L.lastFrameNum, info.currentFrame);
                this.writeU32(m, guestPtr + L.frameRate, frameRate);
                this.writeU32(m, guestPtr + L.frameRateDiv, frameRateDiv);
                this.writeU32(m, guestPtr + L.openFlags, openFlags);
                this.writeU32(m, guestPtr + L.size, bytes.length);
                if (L.numTracks !== null) this.writeU32(m, guestPtr + L.numTracks, tracks.length);

                const session: BinkSession = {
                    guestPtr, engineHandle,
                    width:  info.width, height: info.height,
                    frameCount: info.frameCount, fps,
                    lastFrameMs: 0, paused: false, pausedAtMs: 0, loggedCopy: false, eof: false,
                    audioCtrl: null, lastPlayCursor: 0,
                    audioWrapCount: 0, audioBaselineMs: -1, wallBaselineMs: -1,
                    frameDecodeCount: 0,
                    destPtr: 0,
                    destPitch: 0,
                    destHeight: 0,
                    destX: 0,
                    destY: 0,
                    destBpp: 0,
                    explicitDdrawSurface: null,
                    explicitGlideSurfacePtr: 0,
                    d3d9LockTarget: null,
                    lastTextureUploadSeq: -1,
                    appUploadsItsOwnFrames: false,
                    uploadsInStepWithCopy: 0,
                    framesWithoutMatchingUpload: 0,
                    latchSteppedForFrame: -1,
                    lastCopyAtMs: 0,
                    hasBufferApiHint: false,
                    hasPointerFault: false,
                    videoOn: true,
                    tracks, sound: newBinkSound(played),
                    ioSize:  options.ioSize,
                    frameRate, frameRateDiv, openFlags,
                    frameBuffers: 0, ownFrameBuffers: 0, copiedFrame: -Infinity, frameBuffersFault: false, ioSuspended: 0,
                    frameIndex: header ? readBinkFrameIndex(bytes, header) : null,
                    realtime: new BinkRealtimeRing(1000 * frameRateDiv / frameRate, frameRate / frameRateDiv),
                };

                if (!this.openFrameBuffers(session)) {
                    Logger.error(LogCategory.SYSTEM, `BinkOpen(${label}): no memory for the frame buffers of ${info.width}×${info.height}`);
                    process.memory.free(guestPtr);
                    videoEngine.close(engineHandle);
                    return 0;
                }

                session.sound.tracks.forEach((track, i) => {
                    const sab = videoEngine.getAudioSab(engineHandle, i);
                    if (sab) track.control = new Int32Array(sab, 0, 32);
                });
                session.audioCtrl = session.sound.tracks.find(track => track.control)?.control ?? null;
                applyBinkSound(session.sound);

                this.sessions.set(guestPtr, session);
                System.getInstance().videoRouting.openSession({
                    codec: "bink",
                    guestHandle: guestPtr,
                    width: info.width,
                    height: info.height,
                    fps,
                });
                console.log(`[BINK] BinkOpen → 0x${guestPtr.toString(16)} ${info.width}×${info.height} ${info.fps.toFixed(1)}fps ${info.frameCount}f audio=${played.join("+") || "none"} of ${trackIds.join("+") || "none"}`);

                Logger.log(LogCategory.SYSTEM,
                    `BinkOpen(${label}) → 0x${guestPtr.toString(16)} ` +
                    `(${info.width}×${info.height} ${info.fps.toFixed(2)}fps ${info.frameCount}f)`);
                return guestPtr;

            } catch (e) {
                console.error(`[BINK] BinkOpen(${label}) error:`, e);
                Logger.error(LogCategory.SYSTEM, `BinkOpen(${label}) error: ${e}`);
                return 0;
            }
        };

        const opened = (result: number): number => {
            this.setError(result === 0 ? "Error opening file." : "");
            // BinkSetSoundTrack speaks for one movie.
            if (result !== 0) this.soundTracks = null;
            return result;
        };
        this.exports["_BinkOpen@8"] = (async (_ctx, mem, args) =>
            opened(await openBink(mem, args[0]!, args[1]!, {
                fileOffset: null, frameRate: null, ioSize: this.pendingIoSize, tracks: this.soundTracks,
            }))) as ThunkImplementation;

        this.exports["_BinkOpenWithOptions@12"] = (async (_ctx, mem, args) => {
            const at = args[1]! >>> 0, flags = args[2]! >>> 0;
            const options = readBinkOpenOptions(flags, offset => (at ? Mem.readUint32(at + offset) : null) ?? 0xffffffff, readTrackList);
            if (options.ownIo) Logger.warn(LogCategory.SYSTEM, "[BinkW32] BinkOpenWithOptions: the program's own file functions are not called, the name is opened as a file");
            return opened(await openBink(mem, args[0]!, flags, options));
        }) as ThunkImplementation;

        // в”Ђв”Ђ BinkDoFrame(HBINK) в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
        // Always SYNC — pacing is handled by BinkWait (above).  DoFrame only
        // decodes the current frame.  Keeping this sync is critical: an async
        // thunk costs ~70ms spin-loop overhead per call even for immediate
        // return, and a busy-wait here blocked DDraw Blt from presenting
        // (66ms JS thread stall → only 58/2427 frames reached the screen).
        this.exports["_BinkDoFrame@4"] = (_ctx, _mem, args) => {
            const bink = args[0];
            const s = this.sessions.get(bink);
            if (!s || s.engineHandle < 0) return 0;
            this._logApi(bink, "DoFrame", `paused=${s.paused} eof=${s.eof}`);

            if (s.paused || s.eof) return 0;

            this._decodeFrame(s, bink);
            if (!s.eof && s.videoOn) this.fillFrameBuffers(s);
            if (!s.eof && s.videoOn) {
                System.getInstance().videoRouting.onFrameDecoded({
                    codec: "bink",
                    guestHandle: bink,
                    frame: this.buildFrameViews(s),
                    hasAppManagedSink: this.hasAppManagedSink(s),
                    targetHint: this.getRoutingTargetHint(s),
                    legacyPrimarySink: null,
                    explicitDdrawSink: s.explicitDdrawSurface ? () => this.submitExplicitDdrawSink(s) : null,
                    explicitGlideSink: null,
                });
            }
            return 0;
        };

        // ── Frames on Bink's own threads ─────────────────────────────────────────
        // The engine decodes within BinkDoFrame, so a frame is done when it has been asked for and no wait is long.
        const isAsyncThread = (mask: number, thread: number): boolean => thread >>> 0 < BINK_ASYNC_THREADS && (mask >> thread & 1) !== 0;
        this.exports["_BinkStartAsyncThread@8"] = (_ctx, _mem, args) => {
            const thread = args[0]! >>> 0;
            if (thread >= BINK_ASYNC_THREADS || isAsyncThread(this.asyncThreads, thread)) return 0;
            this.asyncThreads |= 1 << thread;
            return 1;
        };
        // Two threads share the work: one that does not run is an error, but the other decodes.
        this.exports["_BinkDoFrameAsync@12"] = (ctx, mem, args) => {
            if (!args[0]) return 0;
            const first = isAsyncThread(this.asyncThreads, args[1]!);
            if (!first) this.setError("Invalid thread number.");
            if (!first && !isAsyncThread(this.asyncThreads, args[2]!)) return 0;
            this.exports["_BinkDoFrame@4"]!(ctx, mem, args);
            return 1;
        };
        this.exports["_BinkDoFrameAsyncWait@8"] = () => 1;
        this.exports["_BinkRequestStopAsyncThread@4"] = (_ctx, _mem, args) => {
            if (!isAsyncThread(this.asyncThreads, args[0]!)) return 0;
            this.asyncThreads &= ~(1 << args[0]!);
            this.asyncStops |= 1 << args[0]!;
            return 1;
        };
        this.exports["_BinkWaitStopAsyncThread@4"] = (_ctx, _mem, args) => {
            if (!isAsyncThread(this.asyncStops, args[0]!)) return 0;
            this.asyncStops &= ~(1 << args[0]!);
            return 1;
        };

        // ── BinkGetFrameBuffersInfo(HBINK, BINKFRAMEBUFFERS*) ───────────────────
        // What to allocate, not where it is: every plane the stream has carries Allocate = 1
        // and no pointer, whether or not Bink keeps buffers of its own. Titles create their
        // textures from the Allocate flags.
        this.exports["_BinkGetFrameBuffersInfo@8"] = (_ctx, _mem, args) => {
            const bink = args[0];
            const out  = args[1];
            const s = this.sessions.get(bink);
            if (!s || !out) return 0;
            if (!this.validateWritableSpan(out, BINKFRAMEBUFFERS_SIZE)) {
                Logger.warn(LogCategory.SYSTEM,
                    `[BINK] BinkGetFrameBuffersInfo(0x${bink.toString(16)}): unwritable target 0x${out.toString(16)}`);
                return 0;
            }
            this._logApi(bink, "GetFrameBuffersInfo", `out=0x${out.toString(16)}`);

            describeBinkFrameBuffers(this.getMemory(), out,
                binkFrameBuffersNeed(s.width, s.height, s.frameCount, (s.openFlags & BINK_OPEN_ALPHA) !== 0));
            return 0;
        };

        // ── BinkRegisterFrameBuffers(HBINK, BINKFRAMEBUFFERS*) ──────────────────
        // Bink keeps the pointer, not a copy: titles relock their textures and rewrite the
        // plane addresses before a decode, and read FrameNum back out of the same struct.
        this.exports["_BinkRegisterFrameBuffers@8"] = (_ctx, _mem, args) => {
            const bink = args[0];
            const set  = args[1];
            const s = this.sessions.get(bink);
            if (!s || !set) return 0;
            if (s.frameBuffers !== set) this._logApi(bink, "RegisterFrameBuffers", `set=0x${set.toString(16)}`);
            s.frameBuffers = set;
            if (this.layout.frameBuffers !== null) this.writeU32(this.getMemory(), bink + this.layout.frameBuffers, set);
            return 0;
        };

        // ── BinkGetRealtime(HBINK, BINKREALTIME*, frames) ───────────────────────
        // Rates over the last `frames` frames, 0 = as many as are kept. The file is in memory
        // from BinkOpen on, so the read buffer is the file and nothing is spent reading it.
        this.exports["_BinkGetRealtime@12"] = (_ctx, _mem, args) => {
            const bink = args[0];
            const out  = args[1];
            const s = this.sessions.get(bink);
            if (!s || !out || !this.validateWritableSpan(out, BINKREALTIME_SIZE)) return 0;
            const m = this.getMemory();
            const L = this.layout;
            const frameNum = this.readU32(m, bink + L.frameNum);
            const frames = Math.max(1, Math.min(s.realtime.clamp(args[2] >>> 0), frameNum - 1));
            const { timeMs, decodeMs } = s.realtime.span(frames);
            const size = this.readU32(m, bink + L.size);
            m.fill(0, out, out + BINKREALTIME_SIZE);
            this.writeU32(m, out + BRT.FrameNum, L.lastFrameNum === null ? frameNum : this.readU32(m, bink + L.lastFrameNum));
            this.writeU32(m, out + BRT.FrameRate, s.frameRate);
            this.writeU32(m, out + BRT.FrameRateDiv, s.frameRateDiv);
            this.writeU32(m, out + BRT.Frames, frames);
            this.writeU32(m, out + BRT.FramesTime, timeMs);
            this.writeU32(m, out + BRT.FramesVideoDecompTime, decodeMs);
            this.writeU32(m, out + BRT.ReadBufferSize, size);
            this.writeU32(m, out + BRT.ReadBufferUsed, size);
            const index = s.frameIndex;
            if (index && frameNum < index.length && frameNum >= frames) {
                const bytes = (index[frameNum] & ~1) - (index[frameNum - frames] & ~1);
                this.writeU32(m, out + BRT.FramesDataRate, Math.floor(bytes * s.frameRate / (s.frameRateDiv * frames)));
            }
            return 0;
        };

        // ── BinkGetKeyFrame(HBINK, frame, flags) → frame number, 0 = none ───────
        this.exports["_BinkGetKeyFrame@12"] = (_ctx, _mem, args) => {
            const s = this.sessions.get(args[0]);
            if (!s?.frameIndex) return 0;
            return findBinkKeyFrame(s.frameIndex, s.frameCount, args[1] >>> 0, args[2] >>> 0);
        };

        // ── BinkControlBackgroundIO(HBINK, control) → 1 while suspended ─────────
        // 1 suspends, 2 resumes, anything else only asks. There is no reader to stop.
        this.exports["_BinkControlBackgroundIO@8"] = (_ctx, _mem, args) => {
            const s = this.sessions.get(args[0]);
            if (!s) return 0xffffffff;
            if (args[1] & 1) s.ioSuspended = 1;
            else if (args[1] & 2) s.ioSuspended = 0;
            return s.ioSuspended;
        };

        // ── BinkShouldSkip(HBINK) ───────────────────────────────────────────────
        // "Is playback far enough behind that this frame should be decoded but not
        // shown?" Real Bink answers from the audio clock; so do we. A stream with no
        // audio has no clock to fall behind, and a finished one has nothing to skip.
        this.exports["_BinkShouldSkip@4"] = (_ctx, _mem, args) => {
            const bink = args[0];
            const s = this.sessions.get(bink);
            if (!s || s.eof || s.paused || s.engineHandle < 0) return 0;
            if (!s.audioCtrl || s.audioBaselineMs < 0 || s.fps <= 0) return 0;
            const audioMs = this._getAudioTimeMs(s);
            if (audioMs < 0) return 0;
            const frameMs = 1000 / s.fps;
            const videoMs = s.frameDecodeCount * frameMs;
            // One whole frame behind is the point past which showing it is worse than
            // dropping it — the same threshold Bink's own pacing uses.
            return (audioMs - s.audioBaselineMs) - videoMs > frameMs ? 1 : 0;
        };

        // ── BinkOpenDirectSound(LPDIRECTSOUND) ──────────────────────────────────
        // Passed to BinkSetSoundSystem as a FUNCTION POINTER; Bink calls it at open time
        // to bind the track to DirectSound. Our audio path already owns output, so binding
        // succeeds with nothing to do — but it must say so, because 0 means "no sound
        // system" and the guest then plays the movie mute.
        this.exports["_BinkOpenDirectSound@4"] = (_ctx, _mem, _args) => 1;
        this.exports["_BinkOpenXAudio2@4"] = (_ctx, _mem, _args) => 1;

        // BinkSetWillLoop(HBINK, onoff): lets Bink read the start again ahead of the end. The program sees the open flag.
        this.exports["_BinkSetWillLoop@8"] = (_ctx, _mem, args) => {
            const bink = args[0]!, s = this.sessions.get(bink);
            if (!s) return 0;
            const at = bink + this.layout.openFlags, m = this.getMemory(), flags = this.readU32(m, at) & ~BINK_OPEN_WILL_LOOP;
            this.writeU32(m, at, args[1] ? flags | BINK_OPEN_WILL_LOOP : flags);
            return 0;
        };

        // в”Ђв”Ђ BinkCopyToBuffer(HBINK, void* buf, pitch, h, x, y, flags) в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
        this.exports["_BinkCopyToBuffer@28"] = (_ctx, _mem, args) => {
            const bink    = args[0];
            const destPtr = args[1];
            const pitch   = args[2];
            const destH   = args[3];
            const destX   = args[4];
            const destY   = args[5];
            const rawFlags = args[6];

            const s = this.sessions.get(bink);
            if (!s || s.engineHandle < 0 || !destPtr) return 0;
            this._logApi(bink, "CopyToBuffer", `dest=0x${destPtr.toString(16)} pitch=${pitch}`);
            s.copiedFrame = s.frameDecodeCount;

            const { surf, destBpp, copyWidth, rows, destSurface } = this.getCopyGeometry(
                s, destPtr, pitch, destH, destX, destY, this.lastSurfaceBpp, rawFlags,
            );
            if (!s.loggedCopy) {
                s.loggedCopy = true;
                Logger.log(LogCategory.SYSTEM, `[BINK] BinkCopyToBuffer: bink=0x${bink.toString(16)} dest=0x${destPtr.toString(16)} ` +
                    `pitch=${pitch} destH=${destH} destX=${destX} destY=${destY} flags=0x${rawFlags.toString(16)} ` +
                    `video=${s.width}x${s.height} copy=${copyWidth}x${rows} surf=${surf} destBpp=${destBpp} ` +
                    `storedBpp=${this.lastSurfaceBpp} d3d8=${destSurface ? `${destSurface.width}x${destSurface.height}` : "no"}`);
            }

            s.destPtr = destPtr;
            s.destPitch = pitch;
            s.destHeight = destH;
            s.destX = destX;
            s.destY = destY;
            s.destBpp = destBpp;
            s.lastCopyAtMs = performance.now();
            s.hasBufferApiHint = true;
            s.hasPointerFault = false;
            this.updateExplicitSinkHints(s, destPtr);

            if (rows <= 0 || copyWidth <= 0) return 0;
            const markPointerFault = () => {
                if (!s.hasPointerFault) {
                    s.hasPointerFault = true;
                    Logger.warn(
                        LogCategory.SYSTEM,
                        `[BinkW32] invalid target span in BinkCopyToBuffer bink=0x${bink.toString(16)} ptr=0x${destPtr.toString(16)} bpp=${destBpp}`
                    );
                }
                s.destPtr = 0;
                s.hasBufferApiHint = false;
                s.explicitDdrawSurface = null;
                s.explicitGlideSurfacePtr = 0;
            };

            // 8bpp: use PAL8 indices directly if available
            if (surf === BinkSurface.P8) {
                const pal8 = videoEngine.getFramePal8(s.engineHandle);
                if (pal8) {
                    for (let row = 0; row < rows; row++) {
                        const srcOff = row * s.width;
                        const dstOff = destPtr + (destY + row) * pitch + destX;
                        const rowData = pal8.indices.subarray(srcOff, srcOff + copyWidth);
                        if (!this.writeBytesChecked(dstOff, rowData)) {
                            markPointerFault();
                            return 0;
                        }
                    }
                    this.markCopyTargetWritten(destSurface);
                    return 0;
                }
                // Fallback: BGRA → luminance
                const bgra = videoEngine.getFrameBgra(s.engineHandle);
                if (!bgra) return 0;
                const rowScratch = new Uint8Array(copyWidth);
                for (let row = 0; row < rows; row++) {
                    for (let x = 0; x < copyWidth; x++) {
                        const si = (row * s.width + x) * 4;
                        rowScratch[x] = (bgra[si + 2] * 77 + bgra[si + 1] * 150 + bgra[si] * 29) >> 8;
                    }
                    const dstOff = destPtr + (destY + row) * pitch + destX;
                    if (!this.writeBytesChecked(dstOff, rowScratch)) {
                        markPointerFault();
                        return 0;
                    }
                }
                this.markCopyTargetWritten(destSurface);
                return 0;
            }

            // RGB565 only: the WASM-side packer emits exactly that layout (memcpy per row,
            // ~8-15x faster). Every other 16bpp BINKSURFACE goes through pack16.
            if (surf === BinkSurface.RGB565) {
                const rgb565 = videoEngine.getFrameRgb565(s.engineHandle);
                if (rgb565) {
                    const srcPitch = s.width * 2;
                    for (let row = 0; row < rows; row++) {
                        const srcOff = row * srcPitch;
                        const dstOff = destPtr + (destY + row) * pitch + destX * 2;
                        const rowData = rgb565.subarray(srcOff, srcOff + copyWidth * 2);
                        if (!this.writeBytesChecked(dstOff, rowData)) {
                            markPointerFault();
                            return 0;
                        }
                    }
                    this.markCopyTargetWritten(destSurface);
                    return 0;
                }
                // Fallthrough: use JS-side typed array conversion (Tier 1)
            }

            const bgra = videoEngine.getFrameBgra(s.engineHandle);
            if (!bgra) return 0;

            const srcPitch = s.width * 4;
            const rowScratch = new Uint8Array(copyWidth * destBpp);
            const dither = destBpp === 2 && EmulatorConfig.getInstance().quality.videoDither;
            for (let row = 0; row < rows; row++) {
                const srcOff = row * srcPitch;
                const dstOff = destPtr + (destY + row) * pitch + destX * destBpp;
                copyDecodedRow(bgra, srcOff, rowScratch, 0, copyWidth, surf, dither ? row : -1);
                if (!this.writeBytesChecked(dstOff, rowScratch)) {
                    markPointerFault();
                    return 0;
                }
            }
            this.markCopyTargetWritten(destSurface);
            return 0;
        };

        // в”Ђв”Ђ BinkCopyToBufferRect(HBINK, buf, pitch, h, x, y, l, t, w, h2, flags) в”Ђв”Ђ
        this.exports["_BinkCopyToBufferRect@44"] = (_ctx, _mem, args) => {
            const bink    = args[0];
            const destPtr = args[1];
            const pitch   = args[2];
            const destH   = args[3];
            const destX   = args[4];
            const destY   = args[5];
            const srcL    = args[6];
            const srcT    = args[7];
            const srcW    = args[8];
            const srcH2   = args[9];
            const rawFlags = args[10];

            const s = this.sessions.get(bink);
            if (!s || s.engineHandle < 0 || !destPtr) return 0;
            this._logApi(bink, "CopyToBufferRect", `dest=0x${destPtr.toString(16)} pitch=${pitch}`);
            s.copiedFrame = s.frameDecodeCount;

            const clipH = Math.min(srcH2, destH - destY, s.height - srcT);
            const clipW = Math.min(srcW, s.width - srcL);
            if (clipH <= 0 || clipW <= 0) return 0;

            const declared = binkSurfaceFromFlags(rawFlags);
            const destSurface = this.resolveBitmapTextureTarget(destPtr);
            // The heuristic needs the DESTINATION row width; clipW is the source rect's.
            const surf = declared !== -1
                ? declared
                : binkSurfaceFromBpp(
                    this.lastSurfaceBpp
                    || detectDestBpp(pitch, inferDestRowPixels(pitch, this.lastSurfaceBpp, destSurface) || s.width));
            const destBpp = binkSurfaceBpp(surf);
            if (!s.loggedCopy) {
                s.loggedCopy = true;
                Logger.log(LogCategory.SYSTEM, `[BINK] BinkCopyToBufferRect: bink=0x${bink.toString(16)} dest=0x${destPtr.toString(16)} ` +
                    `pitch=${pitch} destH=${destH} destX=${destX} destY=${destY} flags=0x${rawFlags.toString(16)} ` +
                    `video=${s.width}x${s.height} copy=${clipW}x${clipH} surf=${surf} destBpp=${destBpp} ` +
                    `storedBpp=${this.lastSurfaceBpp} d3d8=${destSurface ? `${destSurface.width}x${destSurface.height}` : "no"}`);
            }
            s.destPtr = destPtr;
            s.destPitch = pitch;
            s.destHeight = destH;
            s.destX = destX;
            s.destY = destY;
            s.destBpp = destBpp;
            s.lastCopyAtMs = performance.now();
            s.hasBufferApiHint = true;
            s.hasPointerFault = false;
            this.updateExplicitSinkHints(s, destPtr);
            const markPointerFault = () => {
                if (!s.hasPointerFault) {
                    s.hasPointerFault = true;
                    Logger.warn(
                        LogCategory.SYSTEM,
                        `[BinkW32] invalid target span in BinkCopyToBufferRect bink=0x${bink.toString(16)} ptr=0x${destPtr.toString(16)} bpp=${destBpp}`
                    );
                }
                s.destPtr = 0;
                s.hasBufferApiHint = false;
                s.explicitDdrawSurface = null;
                s.explicitGlideSurfacePtr = 0;
            };

            // RGB565 only — see BinkCopyToBuffer.
            if (surf === BinkSurface.RGB565) {
                const rgb565 = videoEngine.getFrameRgb565(s.engineHandle);
                if (rgb565) {
                    const fullSrcPitch = s.width * 2;
                    for (let row = 0; row < clipH; row++) {
                        const srcOff = (srcT + row) * fullSrcPitch + srcL * 2;
                        const dstOff = destPtr + (destY + row) * pitch + destX * 2;
                        const rowData = rgb565.subarray(srcOff, srcOff + clipW * 2);
                        if (!this.writeBytesChecked(dstOff, rowData)) {
                            markPointerFault();
                            return 0;
                        }
                    }
                    return 0;
                }
            }

            const bgra = videoEngine.getFrameBgra(s.engineHandle);
            if (!bgra) return 0;

            const fullSrcPitch = s.width * 4;
            const rowScratch = new Uint8Array(clipW * destBpp);
            const dither = destBpp === 2 && EmulatorConfig.getInstance().quality.videoDither;
            for (let row = 0; row < clipH; row++) {
                const srcOff = (srcT + row) * fullSrcPitch + srcL * 4;
                const dstOff = destPtr + (destY + row) * pitch + destX * destBpp;
                copyDecodedRow(bgra, srcOff, rowScratch, 0, clipW, surf, dither ? srcT + row : -1);
                if (!this.writeBytesChecked(dstOff, rowScratch)) {
                    markPointerFault();
                    return 0;
                }
            }
            return 0;
        };

        // в”Ђв”Ђ BinkNextFrame(HBINK) в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
        this.exports["_BinkNextFrame@4"] = (_ctx, _mem, args) => {
            const bink = args[0];
            const s = this.sessions.get(bink);
            if (!s || s.engineHandle < 0) return 0;
            this._logApi(bink, "NextFrame");
            if (!s.paused && !s.eof) {
                System.getInstance().videoRouting.onFrameFinalize({
                    codec: "bink",
                    guestHandle: bink,
                    hasAppManagedSink: this.hasAppManagedSink(s),
                    targetHint: this.getRoutingTargetHint(s),
                    legacyPrimarySink: null,
                    explicitDdrawSink: s.explicitDdrawSurface ? () => this.submitExplicitDdrawSink(s) : null,
                    explicitGlideSink: null,
                });
            }
            const m0 = this.getMemory();
            const prevFrame = this.readU32(m0, bink + this.layout.frameNum);
            const frames = this.readU32(m0, bink + this.layout.frames);
            // Bink LOOPS: BinkNextFrame on the last frame returns to frame 1. A backdrop loop
            // is written as decode → copy → BinkNextFrame with no seek of its own, so the wrap
            // has to happen here or the menu freezes on the closing frame for ever. Advancing
            // the guest counter alone is not the wrap: the DECODER stays parked at EOF, and
            // `eof` then makes BinkDoFrame return before decoding anything again.
            if (s.eof || (frames > 0 && prevFrame >= frames)) {
                videoEngine.gotoFrame(s.engineHandle, 0);
                s.eof = false;
                rebaseBinkPacing(s);
                Logger.log(LogCategory.SYSTEM,
                    `[BinkW32] BinkNextFrame(0x${bink.toString(16)}): wrap ${prevFrame}/${frames} -> 1`);
                this.writeU32(m0, bink + this.layout.frameNum, 1);
                if (this.layout.lastFrameNum !== null) {
                    this.writeU32(m0, bink + this.layout.lastFrameNum, prevFrame);
                }
                return 0;
            }
            videoEngine.nextFrame(s.engineHandle);
            /* Update FrameNum / LastFrameNum in guest struct */
            const info = videoEngine.getInfo(s.engineHandle);
            if (info) {
                const m = this.getMemory();
                this.writeU32(m, bink + this.layout.frameNum, info.currentFrame);
                if (this.layout.lastFrameNum !== null) {
                    this.writeU32(m, bink + this.layout.lastFrameNum, prevFrame);
                }
            }
            return 0;
        };

        // в”Ђв”Ђ BinkWait(HBINK) → 0 = ready, 1 = not ready в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
        // A non-blocking poll, as in the SDK: callers poll BinkWait from their own loop and
        // keep rendering/pumping between frames, so "not yet" must return at once — holding
        // the thread to the frame deadline throttles the whole loop to the video's fps.
        this.exports["_BinkWait@4"] = (_ctx, _mem, args) => {
            const bink = args[0];
            const s = this.sessions.get(bink);
            if (!s || s.paused || s.eof) return 0;

            // First frame or unknown fps — ready immediately
            if (s.lastFrameMs <= 0 || s.fps <= 0) return 0;

            const msPerFrame = 1000 / s.fps;

            // Anchor to the audio baseline and decoded-frame count; a bounded wall-clock
            // fallback prevents a stalled audio clock from blocking playback.
            if (s.audioBaselineMs >= 0 && s.audioCtrl) {
                const targetAudioMs = binkWaitTargetMs(s, msPerFrame);
                const audioMs = this._getAudioTimeMs(s);
                if (audioMs >= 0 && audioMs < targetAudioMs) {
                    const wallElapsed = performance.now() - s.lastFrameMs;
                    if (wallElapsed < msPerFrame * 3) return 1;
                }
                return 0; // ready
            }

            return binkWallClockEarly(s, msPerFrame, performance.now()) ? 1 : 0;
        };

        // в”Ђв”Ђ BinkGoto(HBINK, frame, flags) в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
        this.exports["_BinkGoto@12"] = (_ctx, _mem, args) => {
            const bink  = args[0];
            const frame = args[1];
            const s = this.sessions.get(bink);
            if (!s || s.engineHandle < 0) return 0;
            // Bink numbers frames from 1; the decoder indexes from 0 (its `current_frame`
            // becomes 1 only after the first frame is decoded). Passing the guest's number
            // through unconverted seeks one frame past the requested one.
            videoEngine.gotoFrame(s.engineHandle, Math.max(0, frame - 1));
            s.eof = false; // seeking resets EOF state
            rebaseBinkPacing(s); // the timeline moved; BinkWait's anchors must move with it
            const m = this.getMemory();
            this.writeU32(m, bink + this.layout.frameNum, frame);
            return 0;
        };

        // в”Ђв”Ђ BinkClose(HBINK) в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
        this.exports["_BinkClose@4"] = (_ctx, _mem, args) => {
            const bink = args[0];
            this._logApi(bink, "Close");
            const s = this.sessions.get(bink);
            if (!s) {
                Logger.verbose(LogCategory.SYSTEM, `BinkClose(0x${bink.toString(16)}): unknown handle`);
                return 0;
            }
            videoEngine.close(s.engineHandle);
            (self as any).postMessage({ type: 'video_end' });
            System.getInstance().videoRouting.closeSession("bink", bink);
            process.memory.free(s.guestPtr);
            if (s.ownFrameBuffers) process.memory.free(s.ownFrameBuffers);
            this.sessions.delete(bink);
            this.apiCallLog.delete(bink);
            Logger.log(LogCategory.SYSTEM, `BinkClose(0x${bink.toString(16)}): closed`);
            return 0;
        };

        // в”Ђв”Ђ Buffer API (minimal compatibility + routing hints) в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
        // HBINKBUFFER BinkBufferOpen(HWND, U32 width, U32 height, U32 bufferflags): a real
        // BINKBUFFER the app reads Buffer/BufferPitch/SurfaceType/Height out of, over an
        // off-screen buffer in the primary's pixel format (or the display's).
        this.exports["_BinkBufferOpen@16"]   = (_ctx, _mem, args) => {
            const [hwnd, width, height, flags] = [args[0] >>> 0, args[1] >>> 0, args[2] >>> 0, args[3] >>> 0];
            if (!width || !height || width > 8192 || height > 8192) return 0;
            const display = System.getInstance().ddrawContext?.display;
            const primaryObj = this.ddPrimary
                ? System.getInstance().resourceProvider.getComObjectByAddressFast(this.ddPrimary) : null;
            const primary = primaryObj instanceof DirectDrawSurfaceObject ? primaryObj.getState() : null;
            const bpp = primary?.format.bpp ?? display?.bpp ?? 32;
            let surfaceType = binkSurfaceForPixelFormat(bpp, primary?.format.rMask ?? 0, primary?.format.gMask ?? 0);
            if (surfaceType < 0) surfaceType = BinkSurface.BGRA32;
            const bytesPerPixel = binkSurfaceBpp(surfaceType as BinkSurface);
            const pitch = (width * bytesPerPixel + 3) & ~3;
            const handle = this.process.memory.alloc(BINKBUFFER_ALLOC_BYTES);
            const pixels = handle ? this.process.memory.alloc(pitch * height) : 0;
            if (!handle || !pixels) {
                if (handle) this.process.memory.free(handle);
                Logger.warn(LogCategory.SYSTEM, `[BINK] BinkBufferOpen: cannot allocate ${width}x${height}`);
                return 0;
            }
            const m = this.getMemory();
            m.fill(0, handle, handle + BINKBUFFER_ALLOC_BYTES);
            m.fill(0, pixels, pixels + pitch * height);
            const head: [number, number][] = [
                [BB.width, width], [BB.height, height], [BB.windowWidth, width], [BB.windowHeight, height],
                [BB.surfaceType, surfaceType], [BB.buffer, pixels], [BB.bufferPitch, pitch],
                [BB.screenWidth, display?.width ?? width], [BB.screenHeight, display?.height ?? height],
                [BB.screenDepth, bpp], [BB.stretchWidth, width], [BB.stretchHeight, height],
            ];
            for (const [off, v] of head) this.writeU32(m, handle + off, v);
            this.binkBuffers.set(handle, {
                handle, hwnd, width, height, flags, locked: false, lastBlitAtMs: 0,
                pixels, pitch, bytesPerPixel, destX: 0, destY: 0,
            });
            Logger.log(LogCategory.SYSTEM,
                `BinkBufferOpen(hwnd=0x${hwnd.toString(16)}, ${width}x${height}, flags=0x${flags.toString(16)}) -> ` +
                `0x${handle.toString(16)} surface=${surfaceType} pitch=${pitch} primary=${primary ? "yes" : "no"}`);
            return handle;
        };
        this.exports["_BinkBufferClose@4"]   = (_ctx, _mem, args) => {
            const handle = args[0] >>> 0;
            const buf = this.binkBuffers.get(handle);
            if (buf) {
                for (const s of this.sessions.values()) {
                    if (this.binkBufferAt(s.destPtr) === buf) { s.destPtr = 0; s.explicitDdrawSurface = null; }
                }
                this.binkBuffers.delete(handle);
                this.process.memory.free(buf.pixels);
                this.process.memory.free(handle);
            }
            Logger.verbose(LogCategory.SYSTEM, `BinkBufferClose(0x${handle.toString(16)})`);
            return 0;
        };
        // S32 BinkBufferSetDDPrimary(LPDIRECTDRAWSURFACE): the surface every later
        // BinkBufferBlit draws into. Nonzero = accepted.
        this.exports["_BinkBufferSetDDPrimary@4"] = (_ctx, _mem, args) => {
            this.ddPrimary = args[0] >>> 0;
            Logger.log(LogCategory.SYSTEM, `BinkBufferSetDDPrimary(0x${this.ddPrimary.toString(16)})`);
            return 1;
        };
        // S32 BinkBufferSetOffset(HBINKBUFFER, S32 destx, S32 desty)
        this.exports["_BinkBufferSetOffset@12"] = (_ctx, _mem, args) => {
            const buf = this.binkBuffers.get(args[0] >>> 0);
            if (!buf) return 0;
            buf.destX = args[1] | 0;
            buf.destY = args[2] | 0;
            return 1;
        };
        // void BinkBufferCheckWinPos(HBINKBUFFER, S32* NewWindowX, S32* NewWindowY): Bink may
        // nudge a window position to a blit-friendly alignment. Every position is one here.
        this.exports["_BinkBufferCheckWinPos@12"] = () => 0;
        // S32 BinkBufferSetHWND(HBINKBUFFER, HWND)
        this.exports["_BinkBufferSetHWND@8"] = (_ctx, _mem, args) => {
            const buf = this.binkBuffers.get(args[0] >>> 0);
            if (!buf) return 0;
            buf.hwnd = args[1] >>> 0;
            return 1;
        };
        // void BinkBufferBlit(HBINKBUFFER, BINKRECT* rects, U32 numrects): put the dirty
        // rects on screen — into the DirectDraw primary when one was named.
        this.exports["_BinkBufferBlit@12"] = (_ctx, _mem, args) => {
            const buf = this.binkBuffers.get(args[0] >>> 0);
            if (!buf) return 0;
            buf.lastBlitAtMs = performance.now();
            this.blitBinkBuffer(buf, args[1] >>> 0, Math.min(args[2] >>> 0, 64));
            return 0;
        };
        this.exports["_BinkBufferBlit@16"]   = (_ctx, _mem, args) => {
            const handle = args[0];
            const buf = this.binkBuffers.get(handle);
            if (buf) {
                buf.lastBlitAtMs = performance.now();
                for (const session of this.sessions.values()) {
                    session.hasBufferApiHint = true;
                }
            }
            Logger.verbose(LogCategory.SYSTEM, `BinkBufferBlit(0x${handle.toString(16)})`);
            return 1;
        };
        this.exports["_BinkBufferLock@4"]    = (_ctx, _mem, args) => {
            const handle = args[0];
            const buf = this.binkBuffers.get(handle);
            if (buf) {
                buf.locked = true;
                for (const session of this.sessions.values()) {
                    session.hasBufferApiHint = true;
                }
            }
            Logger.verbose(LogCategory.SYSTEM, `BinkBufferLock(0x${handle.toString(16)})`);
            return 1;
        };
        this.exports["_BinkBufferUnlock@4"]  = (_ctx, _mem, args) => {
            const handle = args[0];
            const buf = this.binkBuffers.get(handle);
            if (buf) {
                buf.locked = false;
            }
            Logger.verbose(LogCategory.SYSTEM, `BinkBufferUnlock(0x${handle.toString(16)})`);
            return 1;
        };

        // в”Ђв”Ђ BinkDDSurfaceType(IDirectDrawSurface*) → Bink surface type в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
        // The return value's meaning depends on the Bink SDK version the game was
        // built with (constants differ!).  We don't know which version, so we
        // return 0 (the game stores and passes it back to BinkCopyToBuffer).
        // The REAL work: store the surface bpp so BinkCopyToBuffer can use it
        // for format conversion, independent of the opaque constant.
        this.exports["_BinkDDSurfaceType@4"] = (_ctx, _mem, args) => {
            const surfAddr = args[0];
            const sys = System.getInstance();

            const d3d8Surface = resolveD3D8TextureSurface(surfAddr);
            if (d3d8Surface) {
                this.lastSurfaceBpp = Math.ceil(d3d8Surface.format.bpp / 8);
                console.log(`[BINK] BinkDDSurfaceType(0x${surfAddr.toString(16)}): ` +
                    `D3D8 ${d3d8Surface.width}x${d3d8Surface.height} bpp=${d3d8Surface.format.bpp} → destBpp=${this.lastSurfaceBpp}`);
                return 0;
            }

            // Try to look up the DDraw surface COM object for its bpp
            const comObj = sys.resourceProvider.getComObjectByAddressFast(surfAddr);
            if (comObj && 'getState' in comObj) {
                const state = (comObj as any).getState();
                if (state?.format) {
                    this.lastSurfaceBpp = Math.ceil(state.format.bpp / 8);
                    console.log(`[BINK] BinkDDSurfaceType(0x${surfAddr.toString(16)}): ` +
                        `bpp=${state.format.bpp} rMask=0x${state.format.rMask.toString(16)} → stored destBpp=${this.lastSurfaceBpp}`);
                    return 0;
                }
            }

            // Fallback: use display bpp from DDraw context
            const ctx = sys.ddrawContext;
            if (ctx) {
                this.lastSurfaceBpp = Math.ceil(ctx.display.bpp / 8);
                console.log(`[BINK] BinkDDSurfaceType(0x${surfAddr.toString(16)}): ` +
                    `fallback display.bpp=${ctx.display.bpp} → stored destBpp=${this.lastSurfaceBpp}`);
                return 0;
            }

            console.log(`[BINK] BinkDDSurfaceType(0x${surfAddr.toString(16)}): no DDraw context, assuming 32bpp`);
            this.lastSurfaceBpp = 4;
            return 0;
        };
        // Returns a char*, never NULL: callers strlen() it to ask whether anything went wrong.
        this.exports["_BinkGetError@0"] = (_ctx, _mem, _args) => this.errorBuffer();
        // BinkService pumps native Bink's background I/O; our engine needs no pumping.
        this.exports["_BinkService@4"]       = (_ctx, _mem, _args) => 0;
        this.exports["_BinkLogoAddress@0"]   = (_ctx, _mem, _args) => 0;
    }

    reset(): void {
        // Engines already closed by System.reset → videoEngine.closeAll().
        this.sessions.clear();
        this.errorPtr = 0;
        this.binkBuffers.clear();
        this.ddPrimary = 0;
        this.apiCallLog.clear();
        this.lastSurfaceBpp = 0;
        this.layout = BINK_LAYOUT_DEFAULT;
        this.buildResolution = null;
        this.pendingIoSize = 0;
        this.asyncThreads = 0;
        this.asyncStops = 0;
        this.soundAbi = DEFAULT_SOUND_ABI;
        this.soundTracks = null;
    }
}
