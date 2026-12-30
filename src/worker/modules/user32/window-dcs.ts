/** The DCs of windows. What is drawn on one gets to the screen when it is released, or with the next frame. */
import { Logger, LogCategory } from '../../core/logger';
import { System } from '../../core/system';
import { ddrawOwnsScreen } from '../ddraw/gdi-visibility';
import type { GDIContext } from '../gdi32/context';
import { repaintChildControls } from './controls';
import { isWindowFullyCoveredByHigherTopLevel } from './dialog-overlay';
import {
    getAbsoluteWindowPosition, getAncestorClipRect, getChildWindowExclusions, getWindowByHandle, isEffectivelyVisible,
    isWindowUpdateLocked, markGuestCustomPaint, shouldSeedPaintFromParent, windows, type WindowInfo,
} from './shared-state';

export function isDialogLikeWindow(window: WindowInfo): boolean {
    return !!window.guestCustomPaint
        || (window.nativeClassName ?? '').toLowerCase() === '#32770';
}

function shouldSuppressWindowOverlay(hWnd: number, window: WindowInfo): boolean {
    const ddraw = System.getInstance().ddrawContext;
    if (!ddraw || ddraw.cooperative.hwnd !== hWnd) return false;
    if (isDialogLikeWindow(window)) return false;
    // Exclusive rights alone put nothing on the display: until a primary surface exists the
    // window's own GDI output (its class-brush erase included) is what the screen shows.
    return ddrawOwnsScreen(ddraw);
}

/** Seed `hdc` from the nearest ancestor that has a retained client image covering it. */
function restoreSeedFromAncestors(gdi: GDIContext, hdc: number, window: WindowInfo): boolean {
    for (let anc = window.parent !== undefined ? windows.get(window.parent) : undefined; anc;
         anc = anc.parent !== undefined ? windows.get(anc.parent) : undefined) {
        if (gdi.seedMemoryDCFromClientBacking?.(hdc, anc.handle)) return true;
    }
    return false;
}

/**
 * Publish a window DC's guest pixels to the overlay: punch child windows out of the
 * blit, retain the guest's client for ShowWindow(SW_HIDE) restore, and skip the
 * composite when the window is not effectively visible. Shared by ReleaseDC and the
 * held-DC flush so both apply one policy (EndPaint has its own, publish-bracketed copy).
 */
export function publishWindowDC(hWnd: number, hDC: number): boolean {
    const gdi = System.getInstance().gdiContext;
    const win = getWindowByHandle(hWnd);
    // No repaintedAfterFlush here: this path restamps only the OS-owned controls, so a
    // guest-owned child's pixels would be destroyed with nothing to bring them back —
    // every child stays punched out regardless of WS_CLIPCHILDREN.
    const exclusions = hWnd ? getChildWindowExclusions(hWnd) : [];
    const flushed = win && (!isEffectivelyVisible(win)
        || isWindowFullyCoveredByHigherTopLevel(win))
        ? false
        : gdi.flushWindowMemoryDCToOverlay(
            hDC,
            exclusions,
            hWnd && !win?.isSystemControl ? hWnd : undefined,
            win ? getAncestorClipRect(win) : null);
    if (flushed) {
        markGuestCustomPaint(hWnd);
        // OS-owned controls (statics/edits) repaint on top of the guest's flush —
        // owner-draw buttons early-out inside repaintChildControls.
        if (win && win.children.length) {
            repaintChildControls(hWnd);
        }
    }
    return flushed;
}

/**
 * Publish every window DC the guest has drawn on and still holds. Real GDI writes
 * through a window DC straight to the screen; ours buffers into the DC's canvas and
 * publishes on release, so a renderer that does GetDC once and BitBlts every frame
 * (the standard Win32 software-renderer shape) would never reach the screen at all.
 * Called once per composite so a frame's worth of GDI calls coalesces into one blit.
 */
export function flushHeldWindowDCs(): void {
    const gdi = System.getInstance().gdiContext;
    const held = gdi.heldDirtyWindowDCs();
    for (const { hdc, hwnd } of held) {
        if (hwnd && isWindowUpdateLocked(hwnd)) {
            gdi.clearDirty(hdc);
            continue;
        }
        publishWindowDC(hwnd, hdc);
    }
}

/** Client-area memory DC; composited to overlay on EndPaint / ReleaseDC. */
export function createWindowClientDC(gdi: GDIContext, hWnd: number): number {
    const window = getWindowByHandle(hWnd);
    if (!window) {
        return gdi.createDC();
    }
    const hdc = gdi.createSizedMemoryDC(window.width, window.height);
    if (hdc) {
        gdi.setDCWindow(hdc, hWnd);
        placeInWindow(gdi, hdc, window);
    }
    return hdc;
}

/** The DC that a window of a class with CS_OWNDC has for its whole life. */
export function ownWindowDC(gdi: GDIContext, window: WindowInfo): number {
    for (const [hdc, state] of gdi.hdcStates) {
        if (!state.own || state.hwnd !== window.handle) continue;
        // Something drawn that is not on the screen yet stays. Otherwise others can have drawn there.
        if (!state.dirty || !state.windowBlit) {
            const { width, height } = window;
            gdi.attachWindowBlit(hdc, 0, 0, width, height);
            gdi.retargetWindowDC(hdc, 0, 0, width, height);
            state.windowBlit = undefined;
            gdi.getDC(hdc)!.clearRect(0, 0, width, height);
            placeInWindow(gdi, hdc, window);
            gdi.clearDirty(hdc);
            gdi.invalidateImageDataCache(hdc);
        }
        return hdc;
    }
    const hdc = createWindowClientDC(gdi, window.handle), state = gdi.hdcStates.get(hdc);
    if (state) state.own = true;
    return hdc;
}

/** Shows in the DC what the window has on the screen, and lets it get there from the DC. */
function placeInWindow(gdi: GDIContext, hdc: number, window: WindowInfo): void {
    const { x, y } = getAbsoluteWindowPosition(window);
    if (!shouldSuppressWindowOverlay(window.handle, window)) {
        gdi.attachWindowBlit(hdc, x, y, window.width, window.height);
        // Prefer retained client backing over the flat overlay. The overlay already
        // holds stamped children / prior captions; seeding from it makes the next
        // GetDC→BitBlt "background snapshot" (menu slide transitions) permanently
        // accumulate every page that was ever shown. Own backing first, then an
        // ancestor's, then overlay only when nothing was retained yet.
        const seeded = shouldSeedPaintFromParent(window)
            ? (restoreSeedFromAncestors(gdi, hdc, window)
                || !!gdi.seedMemoryDCFromClientBacking?.(hdc, window.handle))
            : (!!gdi.seedMemoryDCFromClientBacking?.(hdc, window.handle)
                || restoreSeedFromAncestors(gdi, hdc, window));
        if (!seeded) {
            gdi.seedMemoryDCFromOverlay(hdc);
        }

        // A RECT/FRAME STATIC and the child page it hosts form one retained page
        // surface. USER clips an oversized page to the host; normalize that clipped
        // raster edge from adjacent page pixels so a stale placeholder/background
        // edge cannot survive the next flush on either level.
        const type = window.style & 0x001f;
        const parent = window.parent !== undefined ? windows.get(window.parent) : undefined;
        const parentType = (parent?.style ?? 0) & 0x001f;
        const isStaticHost = window.isSystemControl
            && window.systemControlClass?.toLowerCase() === 'static'
            && type >= 0x0004 && type <= 0x0009 && window.children.length > 0;
        const isHostedPage = parent?.isSystemControl
            && parent.systemControlClass?.toLowerCase() === 'static'
            && parentType >= 0x0004 && parentType <= 0x0009;
        if ((isStaticHost || isHostedPage) && window.width > 6 && window.height > 6) {
            const dcCtx = gdi.getDC(hdc);
            if (dcCtx) {
                const edge = 3;
                let clipX = 0;
                let clipY = 0;
                let clipW = window.width;
                let clipH = window.height;
                if (isHostedPage) {
                    const clip = getAncestorClipRect(window);
                    if (clip) {
                        clipX = Math.max(0, Math.floor(clip.x - x));
                        clipY = Math.max(0, Math.floor(clip.y - y));
                        clipW = Math.min(window.width - clipX, Math.ceil(clip.w));
                        clipH = Math.min(window.height - clipY, Math.ceil(clip.h));
                    }
                }
                const snapshot = new OffscreenCanvas(window.width, window.height);
                const snapshotCtx = snapshot.getContext('2d');
                if (snapshotCtx && clipW > edge * 2 && clipH > edge * 2) {
                    snapshotCtx.drawImage(dcCtx.canvas, 0, 0);
                    dcCtx.imageSmoothingEnabled = false;
                    dcCtx.drawImage(snapshot, clipX + edge, clipY + edge, clipW - edge * 2, 1,
                        clipX + edge, clipY, clipW - edge * 2, edge);
                    dcCtx.drawImage(snapshot, clipX + edge, clipY + clipH - edge - 1, clipW - edge * 2, 1,
                        clipX + edge, clipY + clipH - edge, clipW - edge * 2, edge);
                    dcCtx.drawImage(snapshot, clipX + edge, clipY + edge, 1, clipH - edge * 2,
                        clipX, clipY + edge, edge, clipH - edge * 2);
                    dcCtx.drawImage(snapshot, clipX + clipW - edge - 1, clipY + edge, 1, clipH - edge * 2,
                        clipX + clipW - edge, clipY + edge, edge, clipH - edge * 2);
                    dcCtx.drawImage(snapshot, clipX + edge, clipY + edge, 1, 1,
                        clipX, clipY, edge, edge);
                    dcCtx.drawImage(snapshot, clipX + clipW - edge - 1, clipY + edge, 1, 1,
                        clipX + clipW - edge, clipY, edge, edge);
                    dcCtx.drawImage(snapshot, clipX + edge, clipY + clipH - edge - 1, 1, 1,
                        clipX, clipY + clipH - edge, edge, edge);
                    dcCtx.drawImage(snapshot, clipX + clipW - edge - 1, clipY + clipH - edge - 1, 1, 1,
                        clipX + clipW - edge, clipY + clipH - edge, edge, edge);
                }
            }
        }
    } else {
        Logger.verbose(LogCategory.USER32,
            `createWindowClientDC: suppress overlay for exclusive DDraw hwnd=0x${window.handle.toString(16)}`);
    }
}
