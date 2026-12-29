/**
 * The Bink container header (`BIK` + revision) and the frame index behind it: what BinkOpen
 * copies into HBINK, and what BinkGetKeyFrame and BinkGetRealtime answer from.
 *
 * Byte offsets: 0 magic, 4 size, 8 frames, 12 largest frame, 16 frames again, 20 width,
 * 24 height, 28/32 frame rate as a fraction, 36 video flags, 40 audio track count; then three
 * dwords per track and one offset per frame plus the end, whose bit 0 marks a key frame.
 * Revision `k` has one more dword before the tracks.
 */

export const BINK_HEADER_BYTES = 44;
const BYTES_PER_TRACK = 12;
const MAX_TRACKS = 256;

export interface BinkHeader {
    frames: number;
    width: number;
    height: number;
    /** Frames per second as `frameRate / frameRateDiv`; the divisor is never 0. */
    frameRate: number;
    frameRateDiv: number;
    videoFlags: number;
    audioTracks: number;
    /** Where the three dwords per track begin. */
    tracksAt: number;
}

/** Null when the bytes are not a Bink 1 stream. */
export function parseBinkHeader(bytes: Uint8Array): BinkHeader | null {
    if (bytes.length < BINK_HEADER_BYTES) return null;
    if (bytes[0] !== 0x42 /* B */ || bytes[1] !== 0x49 /* I */ || bytes[2] !== 0x4b /* K */) return null;
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
        frames: v.getUint32(8, true),
        width: v.getUint32(20, true),
        height: v.getUint32(24, true),
        frameRate: v.getUint32(28, true),
        frameRateDiv: v.getUint32(32, true) || 1,
        videoFlags: v.getUint32(36, true),
        audioTracks: v.getUint32(40, true),
        tracksAt: BINK_HEADER_BYTES + (bytes[3] === 0x6b /* k */ ? 4 : 0),
    };
}

/** The frame offsets of a whole stream (frames + 1 of them), or null when the table is cut short. */
export function readBinkFrameIndex(bytes: Uint8Array, header: BinkHeader): Uint32Array | null {
    if (header.audioTracks > MAX_TRACKS) return null;
    const start = header.tracksAt + header.audioTracks * BYTES_PER_TRACK;
    const count = header.frames + 1;
    if (start + count * 4 > bytes.length) return null;
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const index = new Uint32Array(count);
    for (let i = 0; i < count; i++) index[i] = v.getUint32(start + i * 4, true);
    return index;
}

/** The three dwords of an audio track. */
export interface BinkTrack {
    /** The most bytes that one frame decodes to. */
    maxSize: number;
    /** The sample rate, and from bit 16 on what the data is. */
    type: number;
    /** What the BinkSet... calls name the track by. */
    id: number;
}

/** The audio tracks in file order: all their sizes, then all their types, then all their IDs. */
export function readBinkTracks(bytes: Uint8Array, header: BinkHeader): BinkTrack[] {
    const count = header.audioTracks, start = header.tracksAt;
    if (count > MAX_TRACKS || start + count * BYTES_PER_TRACK > bytes.length) return [];
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const read = (field: number, i: number): number => v.getUint32(start + (field * count + i) * 4, true);
    return Array.from({ length: count }, (_, i) => ({ maxSize: read(0, i), type: read(1, i), id: read(2, i) }));
}

/** bink.h BinkGetKeyFrame flags. */
export const BINK_GET_KEY_PREVIOUS = 0;
export const BINK_GET_KEY_NEXT = 1;
export const BINK_GET_KEY_CLOSEST = 2;
/** Do not answer the frame itself, even when it is a key frame. */
export const BINK_GET_KEY_NOT_EQUAL = 0x80;

/** BinkGetKeyFrame: frames count from 1, and 0 means there is no such key frame. */
export function findBinkKeyFrame(index: Uint32Array, frames: number, frame: number, flags: number): number {
    const isKey = (n: number) => n >= 1 && n <= frames && (index[n - 1] & 1) !== 0;
    if (!(flags & BINK_GET_KEY_NOT_EQUAL) && isKey(frame)) return frame;
    switch (flags & 0x7f) {
        case BINK_GET_KEY_PREVIOUS: {
            // The first frame is a key frame by definition, so the search ends there unasked.
            let n = frame - 1;
            while (n > 1 && !isKey(n)) n--;
            return Math.max(0, n);
        }
        case BINK_GET_KEY_NEXT:
            for (let n = frame + 1; n <= frames; n++) if (isKey(n)) return n;
            return 0;
        case BINK_GET_KEY_CLOSEST:
            for (let back = frame - 1, ahead = frame + 1; back >= 1 || ahead <= frames; back--, ahead++) {
                if (isKey(back)) return back;
                if (isKey(ahead)) return ahead;
            }
            return 0;
        default:
            return 0;
    }
}

/** bink.h open flags. */
export const BINK_OPEN_FILE_OFFSET = 0x00000020;
export const BINK_OPEN_WILL_LOOP = 0x00000080;
const BINK_OPEN_FRAME_RATE = 0x00001000;
const BINK_OPEN_IO_PROCESSOR = 0x02000000;
const BINK_OPEN_IO_SIZE = 0x01000000;
export const BINK_OPEN_NO_FRAME_BUFFERS = 0x00000400;
/** Play the tracks BinkSetSoundTrack named instead of the first one. */
export const BINK_OPEN_SOUND_TRACK = 0x00004000;
/** BinkSetSoundTrack keeps this many. */
export const MAX_SELECTED_TRACKS = 32;
/** Decode the alpha plane; in a file header, the stream has one. */
export const BINK_OPEN_ALPHA = 0x00100000;
const BINK_OPEN_GRAYSCALE = 0x00020000;
const BINK_OPEN_SCALE_MASK = 0x70000000;

/** HBINK.OpenFlags as BinkOpen leaves them: the caller's, corrected by what the stream has. */
export function binkOpenFlags(flags: number, videoFlags: number): number {
    let out = (flags | (videoFlags & BINK_OPEN_GRAYSCALE)) & ~BINK_OPEN_SCALE_MASK;
    if (!(videoFlags & BINK_OPEN_ALPHA)) out &= ~BINK_OPEN_ALPHA;
    // All scale bits set asks for none, over the file's own.
    const scale = flags & BINK_OPEN_SCALE_MASK;
    if (scale !== BINK_OPEN_SCALE_MASK) out |= scale || (videoFlags & BINK_OPEN_SCALE_MASK);
    return out >>> 0;
}

/** bink.h BINK_OPEN_OPTIONS: what the BinkSet... calls before BinkOpen say, in one struct. An open flag switches each on. */
export const BOO = { FileOffset: 0, FrameRate: 8, FrameRateDiv: 12, IOBufferSize: 16, Simulate: 20, TotTracks: 24, TrackNums: 28, UserOpen: 32 } as const;
const NOT_SET = 0xffffffff;

export interface BinkOpenOptions {
    /** Where the stream begins in its file; null: at the start, or where the file handle stands. */
    fileOffset: number | null;
    /** In place of the rate in the file. */
    frameRate: { rate: number; div: number } | null;
    ioSize: number;
    /** What BinkSetSoundTrack named; null when it was not called. */
    tracks: readonly number[] | null;
}

/** `read` gives a dword of the struct, `readList` some at an address. The program's own file functions are not used: `ownIo` says that it has some. */
export function readBinkOpenOptions(
    flags: number, read: (offset: number) => number, readList: (address: number, count: number) => number[],
): BinkOpenOptions & { ownIo: boolean } {
    const rate = flags & BINK_OPEN_FRAME_RATE ? read(BOO.FrameRate) : NOT_SET, ioSize = flags & BINK_OPEN_IO_SIZE ? read(BOO.IOBufferSize) : NOT_SET;
    return {
        fileOffset: flags & BINK_OPEN_FILE_OFFSET ? read(BOO.FileOffset) + read(BOO.FileOffset + 4) * 2 ** 32 : null,
        frameRate: rate !== NOT_SET ? { rate, div: read(BOO.FrameRateDiv) || 1 } : null,
        ioSize: ioSize !== NOT_SET ? ioSize : 0,
        tracks: flags & BINK_OPEN_SOUND_TRACK ? readList(read(BOO.TrackNums), Math.min(MAX_SELECTED_TRACKS, read(BOO.TotTracks))) : null,
        ownIo: (flags & BINK_OPEN_IO_PROCESSOR) !== 0 && read(BOO.UserOpen) !== 0,
    };
}

/** bink.h BINKREALTIME, 14 dwords. */
export const BINKREALTIME_SIZE = 56;
export const BRT = {
    FrameNum: 0, FrameRate: 4, FrameRateDiv: 8, Frames: 12,
    FramesTime: 16, FramesVideoDecompTime: 20, FramesAudioDecompTime: 24, FramesReadTime: 28,
    FramesIdleReadTime: 32, FramesThreadReadTime: 36, FramesBlitTime: 40,
    ReadBufferSize: 44, ReadBufferUsed: 48, FramesDataRate: 52,
} as const;

/** The last frames' decode clock, for BinkGetRealtime. Holds about a second of playback. */
export class BinkRealtimeRing {
    private readonly at: Float64Array;
    private readonly decode: Float64Array;
    private count = 0;
    private decodeTotal = 0;

    constructor(private readonly frameMs: number, frames: number) {
        const size = Math.max(2, Math.min(256, Math.round(frames) + 1));
        this.at = new Float64Array(size);
        this.decode = new Float64Array(size);
    }

    /** One frame finished at `now`, after `decodeMs` of work. */
    push(now: number, decodeMs: number): void {
        // The first frame has no predecessor; Bink dates one a nominal frame earlier.
        if (this.count === 0) this.store(now - this.frameMs);
        this.decodeTotal += decodeMs;
        this.store(now);
    }

    private store(now: number): void {
        const i = this.count++ % this.at.length;
        this.at[i] = now;
        this.decode[i] = this.decodeTotal;
    }

    /** How many frames a request for `wanted` can cover, at least 1; 0 asks for all of them. */
    clamp(wanted: number): number {
        const most = Math.max(1, Math.min(this.count, this.at.length) - 1);
        return wanted > 0 ? Math.min(wanted, most) : most;
    }

    /** Milliseconds the last `frames` frames took, never 0 (callers divide by it), and their decode share. */
    span(frames: number): { timeMs: number; decodeMs: number } {
        if (this.count < 2) return { timeMs: 1, decodeMs: 0 };
        const size = this.at.length;
        const last = (this.count - 1) % size;
        const first = (last - frames + size) % size;
        return {
            timeMs: Math.max(1, Math.round(this.at[last] - this.at[first])),
            decodeMs: Math.round(this.decode[last] - this.decode[first]),
        };
    }
}
