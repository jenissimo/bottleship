/**
 * User32 Window functions
 *
 * Atomic implementation for window operations
 */

import { type HleDispatcher, FastPathImplementation, ThunkImplementation, ThunkResult, X86Context } from '../../core/thunking/thunk-dispatcher';
import { syncWindowDCsToGeometry } from './window-dc-geometry';
import { Logger, LogCategory } from '../../core/logger';
import { System } from '../../core/system';
import { EmulatorConfig } from '../../core/emulator-config-manager';
import { DESKTOP_HWND } from '../../runtime/windowing/window-manager';
import { getWindowClass, getWindowClassByName, getWindowClassId } from './class';
import { Marshaler } from '../../core/memory/marshaler';
import { Mem } from '../../core/memory/mem-accessor';
import { hasPendingStartupShowWindow, takeStartupShowWindow } from '../../core/process-startup-info';
import { WindowInfo, windows, getWindowByHandle, getCursorDisplayCount, updateCursorDisplayCount, isGuestCursorVisible, syncHostCursorToGuestState, installCursorAndUpdateHostVisibility, getAbsoluteWindowPosition, markGuestCustomPaint, markWindowPaintCycleRan, killWindowTimers, registerWindowDestroyFinalizer, reorderChildInParent, isWindowPosZOrderRequestValid, shouldSeedPaintFromParent, tryLockWindowUpdate, isWindowUpdateLocked, hasSystemControlChildren, getChildWindowExclusions, isEffectivelyVisible, getAncestorClipRect, getVirtualScreenRect } from './shared-state';
import {
    invalidateWindow,
    validateWindow,
    hasPendingUpdate,
    getWindowUpdateBounds,
    getWindowUpdateQuads,
    consumeNeedsErase,
    clearWindowUpdate,
    removeWindowUpdate,
    readClientRectFromMem,
    writeClientRectToMem,
    type ClientRect,
} from './paint-region';
import { WH_CBT, HCBT_CREATEWND, getHooksOfType } from './hooks';
import { registerWindowDrawingExports, eraseWindowBackgroundWithClassBrush } from './window-drawing';
import { registerDrawStateExports } from './draw-state';
import { registerWindowGeometryExports, removeWindowPlacement, clientSizeFromWindowSize, clientRectFromWindowPos, windowRectFromClientRect, defWindowProcNcHitTest } from './window-geometry';
import { registerWindowQueryExports } from './window-query';
import { registerWindowPropExports } from './window-props';
import { GDIContext } from '../gdi32/context';
import { makeClipRegion, normalizeClipRegion, clipRegionType } from '../gdi32/dc-clip';
import { setRegionContents } from '../gdi32/painting-dc-state';
import { ensureAnimateControlClasses, clearAnimateState, onAnimateShowWindow, isAnimateControlWindow } from './animate-control';
import { clearMciWndState } from '../msvfw32-mciwnd';
import { getBuiltinSystemClass, getDefDlgProcAddress, getDefWindowProcAddress } from './system-classes';
import {
    getSystemCursorHandle, IDC_ARROW, IDC_SIZENESW, IDC_SIZENS, IDC_SIZENWSE, IDC_SIZEWE,
} from './system-cursors';
import { invalidateControlColors } from './control-colors';
import {
    applyScrollInfo,
    readScrollInfo,
    getScrollRange,
    getScrollPos,
    enableScrollBar,
    showScrollBar,
    setScrollRange,
    setScrollPos as setScrollBarPos,
} from './scroll-state';
import { isSentinelWndProc } from './dialog';
import { applyDefaultSetText, handleSystemControlMessage, isContentChangingMessage } from './dialog-control-messages';
import { encodeAnsi, readAnsiOrWideFromGuest } from '../codepage-utils';

const ERROR_CANNOT_FIND_WND_CLASS = 1407;
import { noteDialogOverlayCandidate, eraseDialogOverlay, isWindowFullyCoveredByHigherTopLevel, isOverlayForm } from './dialog-overlay';
import { eraseControlOverlayRect, eraseHiddenWindowPixels, repaintDialogOverlayIfVisible, repaintDialogAfterContentChange, requestGuestDialogPaint } from './dialog-paint';
import {
    resetControlInteractionState,
    handleSystemControlClassMouse,
    handleSystemControlKey,
    takePendingControlNotification,
} from './control-interaction';
import { ddrawOwnsScreen } from '../ddraw/gdi-visibility';
import { paintTraceEnabled, logBeginEndPaint } from './paint-trace';
import { repaintChildControls, applyComboBoxClosedHeight } from './controls';
import { restampOwnedPopups } from './paint-hooks';
import {
    tryEndPaintOwnerDrawChain,
    tryRepaintOwnerDrawButton,
    requestOwnerDrawButtonPaint,
    requestSubclassedControlPaint,
    isOwnerDrawButton,
    isGuestPaintedControl,
    type OwnerDrawDeps,
    type DirectThunkReturn,
} from './owner-draw';
import { beginSyncDestroyDelivery } from './destroy-sync';
import { refreshHostView } from "../../runtime/windowing/host-view-policy";
import {
    postInitialActivationMessages,
    activateTopLevelWindow,
    setForegroundWithFocus,
    resolveForegroundTargets,
    reactivateOwnerIfNeeded,
    deactivateWithoutSuccessor,
    buildPendingActivationSteps,
    buildInitialActivationSteps,
    markPendingActivation,
    markActivationDelivered,
    needsActivationDelivery,
    type ActivationStep,
    resolveActivationWndProc,
    isDialogInitInProgress,
    isWindowInitInProgress,
} from './activation-messages';

function isDialogLikeWindow(window: WindowInfo): boolean {
    return !!window.guestCustomPaint
        || (window.nativeClassName ?? '').toLowerCase() === '#32770';
}

/** Repaint the parent's overlay when a system child (static/logo) moves or resizes.
 *  The parent needn't be a dialog — repaintDialogAfterContentChange handles any
 *  window hosting system controls (plain launcher/menu windows included). */
function repaintParentDialogIfSystemControlGeometryChanged(
    window: WindowInfo,
    moved: boolean,
    resized: boolean,
): void {
    if (!window.isSystemControl || !window.parent || (!moved && !resized)) return;
    const parentHwnd = window.parent;
    const parent = windows.get(parentHwnd);
    if (!parent) return;
    Logger.verbose(LogCategory.USER32,
        `repaint parent dialog 0x${parentHwnd.toString(16)} after child ` +
        `0x${window.handle.toString(16)} id=${window.controlId ?? '?'} ` +
        `${window.systemControlClass ?? '?'} geom → (${window.x},${window.y}) ${window.width}x${window.height}`);
    repaintDialogAfterContentChange(parentHwnd);
}

const WM_SIZE_GEO = 0x0005;
const WM_MOVE_GEO = 0x0003;
const SWP_NOMOVE_GEO = 0x0002;
const SWP_NOSIZE_GEO = 0x0001;

/**
 * Win32 stores CreateWindowEx's hMenu argument as GWLP_ID for every WS_CHILD
 * window. Guest custom controls depend on it just as built-in controls do.
 */
export function controlIdFromCreateWindow(style: number, hMenu: number): number | undefined {
    return (style & 0x40000000) !== 0 ? hMenu >>> 0 : undefined;
}

/**
 * CreateWindowEx is given the WINDOW size; WindowInfo.width/height is the CLIENT size
 * (GetWindowInfo adds the frame back, SetWindowPos converts outer→client on every move).
 * Storing the outer size makes GetClientRect answer with the frame included, so an app
 * that AdjustWindowRect's an exact client area and then sizes its backbuffer and
 * projection from GetClientRect renders rows that fall outside what is presented.
 *
 * hMenu is the menu handle only for a TOP-LEVEL window; on a WS_CHILD it is the control
 * id, and a child has no frame to subtract at all.
 */
export function clientSizeFromCreateWindow(
    style: number, exStyle: number, hMenu: number, width: number, height: number,
): { width: number; height: number } {
    if ((style & 0x40000000) !== 0) return { width, height };
    return clientSizeFromWindowSize(style, exStyle, (hMenu >>> 0) !== 0, width, height);
}

const makeGeometryLParam = (lo: number, hi: number): number =>
    (((lo & 0xFFFF) | ((hi & 0xFFFF) << 16)) >>> 0);

export interface DeferredWindowPosEntry {
    hWnd: number;
    hWndInsertAfter: number;
    x: number;
    y: number;
    cx: number;
    cy: number;
    uFlags: number;
}

// @participant(user32)
const deferWindowPosBatches = new Map<number, DeferredWindowPosEntry[]>();
// @participant(user32)
let nextDeferWindowPosHandle = 1;

interface ApplyWindowPosOptions {
    /** Batch EndDeferWindowPos repaints once after all entries apply. */
    skipDialogOverlayRepaint?: boolean;
}

function resolveGuestWndProc(win: WindowInfo): number {
    // The dialog/window procedure lives in win.wndProc. extraBytes is the guest-owned
    // Win32 DWL/DWLP area (DWLP_MSGRESULT=0, DWLP_DLGPROC=4, DWLP_USER=8) addressed by
    // SetWindowLong/GetWindowLong (idx>>2); it must NOT be aliased to the proc, or a
    // guest SetWindowLong(hDlg, DWLP_MSGRESULT, ...) would clobber it.
    return win.wndProc ?? 0;
}

const WM_PAINT_GEO = 0x000F;

function finishWindowPosRepaint(hWnd: number): void {
    const win = windows.get(hWnd);
    if (!win || !isEffectivelyVisible(win) || !hasPendingUpdate(hWnd)) return;
    if (win.guestCustomPaint) {
        requestGuestDialogPaint(hWnd);
        return;
    }
    if (win.nativeClassName === '#32770' || win.isSystemControl || hasSystemControlChildren(win)) {
        repaintDialogOverlayIfVisible(win.isSystemControl && win.parent ? win.parent : hWnd);
        return;
    }
    System.getInstance().windowManager.postMessage(hWnd, WM_PAINT_GEO, 0, 0);
}

interface SyncActivationPlan {
    steps: ActivationStep[];
    previous: number;
    target: number;
}

/** Plan without changing the active slot: the outgoing WndProc must still see itself
 * active until its WM_NCACTIVATE/WM_ACTIVATE have returned. Other input queues retain
 * their existing asynchronous delivery rather than executing on this guest stack. */
function planSyncActivation(target: number): SyncActivationPlan | undefined {
    const system = System.getInstance(), wm = system.windowManager;
    const previous = wm.getActiveHwnd(), win = windows.get(target);
    if (!win || (win.style & 0x40000000)) return;
    if (isWindowInitInProgress(target)) {
        // ShowWindow and SetWindowPos have already ruled out no-activate requests.
        // Defer the messages until the dialog procedure returns from WM_INITDIALOG.
        if (win.dialogInitInProgress === 'modeless' && win.visible && previous !== target) win.dialogInitInProgress = 'activate';
        return;
    }
    if (previous === target && !needsActivationDelivery(target)) return;
    const currentThread = system.scheduler.getCurrentThreadId();
    if ([target, previous].some(hwnd => hwnd && wm.getWindowOwnerThread(hwnd)
        && wm.getWindowOwnerThread(hwnd) !== currentThread)) {
        activateTopLevelWindow(target);
        return;
    }
    return { previous, target, steps: buildPendingActivationSteps(target, win.wndProc, previous) };
}

/** Reuse the ShowWindow/SetWindowPos suspended frame (or nested direct return) for
 * the sent activation chain, and abandon stale steps after guest reentry. */
function createSyncActivationDelivery(
    ctx: any, plan: SyncActivationPlan | undefined, label: string, stackCleanup: number,
    frame: { id: number; direct?: { returnAddr: number; postEsp: number } },
) {
    let suspension: ReturnType<typeof trySuspendForSyncWindowMessage> | undefined;
    const identities = new Map(plan?.steps.map(s => [s.hwnd, windows.get(s.hwnd)]));
    const targetInfo = plan ? windows.get(plan.target) : undefined;
    let index = 0, committed = false;
    let focusAfterCommit = 0;
    const run = (complete: () => number | null): number | null => {
        if (!plan) return complete();
        const wm = System.getInstance().windowManager;
        while (index < plan.steps.length) {
            const step = plan.steps[index]!;
            const outgoing = step.hwnd === plan.previous && (step.msg === 0x86 || step.msg === 6)
                && step.wParam === 0 && plan.previous !== plan.target;
            if (wm.getActiveHwnd() !== (committed ? plan.target : plan.previous)) return complete();
            if (!committed && !outgoing) {
                if (plan.target && (windows.get(plan.target) !== targetInfo
                    || !targetInfo?.visible || targetInfo.pendingDestroy || isWindowInitInProgress(plan.target))) return complete();
                if (plan.target) wm.setActiveWindow(plan.target);
                else wm.clearActiveWindow(plan.previous);
                if (plan.previous !== plan.target) markPendingActivation(plan.previous);
                if (plan.target) markActivationDelivered(plan.target); // Before the first incoming guest callback.
                committed = true;
                focusAfterCommit = wm.getFocusHwnd();
            }
            index++;
            const live = windows.get(step.hwnd);
            if (!live || live !== identities.get(step.hwnd) || live.pendingDestroy) continue;
            if (committed && plan.target && (!targetInfo?.visible || targetInfo.pendingDestroy)) return complete();
            if (step.msg === 7 && wm.getFocusHwnd() !== focusAfterCommit) continue;
            const owner = wm.getWindowOwnerThread(step.hwnd);
            if (owner && owner !== System.getInstance().scheduler.getCurrentThreadId()) {
                wm.postMessage(step.hwnd, step.msg, step.wParam, step.lParam);
                continue;
            }
            const sent = trySuspendForSyncWindowMessage(ctx, step.hwnd, step.msg, step.wParam, step.lParam,
                label, stackCleanup, () => run(complete), frame.id || undefined, frame.direct);
            if (sent.suspended) {
                suspension = sent;
                frame.id = sent.frameId;
                frame.direct = sent.directThunkReturn;
                return null;
            }
        }
        return complete();
    };
    return { run, get suspension() { return suspension; } };
}

function trySuspendForSyncWindowMessage(
    ctx: any,
    hWnd: number,
    msg: number,
    wParam: number,
    lParam: number,
    label: string,
    stackCleanup: number,
    /** Receives the target WndProc's LRESULT; returns this thunk's value (null = chained). */
    onComplete: (wndProcResult: number) => number | null,
    existingFrameId?: number,
    existingDirectReturn?: { returnAddr: number; postEsp: number },
): {
    suspended: true;
    callbackId: number;
    frameId: number;
    reusedFrame: boolean;
    directThunkReturn?: { returnAddr: number; postEsp: number };
} | { suspended: false } {
    const win = windows.get(hWnd);
    // A subclassed system control's wndproc IS the guest's — sync messages must reach it.
    if (!win || (win.isSystemControl && !win.wndProcSubclassed)) return { suspended: false };

    // Win32 does not re-enter WM_PAINT while WM_CREATE / WM_INITDIALOG is running.
    if (msg === WM_PAINT_GEO && isWindowInitInProgress(hWnd)) {
        return { suspended: false };
    }

    const wndProc = resolveGuestWndProc(win);
    if (!wndProc || isSentinelWndProc(wndProc)) return { suspended: false };

    const system = System.getInstance();
    const callbackManager = system.process?.dispatcher?.callbackManager;
    const mem = system.process?.v86?.mem8 ?? system.process?.v86?.v86?.cpu?.mem8;
    if (!callbackManager || !mem) return { suspended: false };

    let frameId = existingFrameId ?? 0;
    let reusedFrame = !!existingFrameId;
    if (!frameId) {
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const thunkReturnAddr = existingDirectReturn?.returnAddr
            ?? (view.getUint32(ctx.esp, true) >>> 0);
        const stubRange = callbackManager.getStubPoolRange();
        if (existingDirectReturn
            || (thunkReturnAddr >= stubRange.base && thunkReturnAddr < stubRange.end)) {
            // This API thunk itself was called from a guest callback. Complete only
            // this nested thunk and return to its callback stub; consuming the outer
            // suspended frame would abandon the rest of the current WndProc.
            const directThunkReturn = existingDirectReturn ?? {
                returnAddr: thunkReturnAddr,
                postEsp: (ctx.esp + 4 + stackCleanup) >>> 0,
            };
            const nested = callbackManager.invokeCallback(
                wndProc,
                [hWnd, msg, wParam, lParam],
                0,
                undefined,
                false,
                `${label}:sync0x${msg.toString(16)}`,
                undefined,
                {
                    directThunkReturn: {
                        ...directThunkReturn,
                        complete: onComplete,
                    },
                },
            );
            if (!nested.callbackId) return { suspended: false };
            return {
                suspended: true,
                callbackId: nested.callbackId,
                frameId: 0,
                reusedFrame: true,
                directThunkReturn,
            };
        } else {
            frameId = callbackManager.saveSuspendedThunkContext(
                { ...ctx, returnAddr: thunkReturnAddr },
                stackCleanup,
                label,
            );
        }
        if (!frameId) return { suspended: false };
    }

    const first = callbackManager.invokeCallback(
        wndProc,
        [hWnd, msg, wParam, lParam],
        0,
        onComplete,
        false,
        `${label}:sync0x${msg.toString(16)}`,
        frameId,
    );
    if (first.callbackId === 0) return { suspended: false };
    return { suspended: true, callbackId: first.callbackId, frameId, reusedFrame };
}

/** Shared SetWindowPos / DeferWindowPos geometry apply; the rectangle is the CLIENT one. */
function applyWindowPosGeometry(
    hWnd: number,
    x: number,
    y: number,
    cx: number,
    cy: number,
    uFlags: number,
    options?: ApplyWindowPosOptions,
): { moved: boolean; resized: boolean } | null {
    const window = windows.get(hWnd);
    if (!window) return null;

    const moving = !(uFlags & SWP_NOMOVE_GEO) && (x !== window.x || y !== window.y);
    const resizing = !(uFlags & SWP_NOSIZE_GEO)
        && (cx !== window.width || cy !== window.height);

    if (window.isSystemControl && resizing) {
        Logger.log(LogCategory.USER32,
            `SetWindowPos: system control 0x${hWnd.toString(16)} id=${window.controlId ?? '?'} ` +
            `→ ${cx}x${cy} (was ${window.width}x${window.height})`);
    }

    if ((moving || resizing) && !(uFlags & 0x0008 /* SWP_NOREDRAW */)
        && isEffectivelyVisible(window)) {
        eraseHiddenWindowPixels(window, true);
    }
    if (!(uFlags & SWP_NOMOVE_GEO)) {
        window.x = x;
        window.y = y;
    }
    if (!(uFlags & SWP_NOSIZE_GEO)) {
        window.width = cx;
        window.height = cy;
    }

    const wmWin = System.getInstance().windowManager.getWindow(hWnd);
    if (wmWin) {
        if (!(uFlags & SWP_NOMOVE_GEO)) {
            wmWin.rect.x = window.x;
            wmWin.rect.y = window.y;
        }
        if (!(uFlags & SWP_NOSIZE_GEO)) {
            wmWin.rect.w = window.width;
            wmWin.rect.h = window.height;
        }
    }

    if (!(uFlags & 0x0008 /* SWP_NOREDRAW */)) {
        repaintParentDialogIfSystemControlGeometryChanged(window, moving, resizing);
    }

    if (moving || resizing) {
        syncWindowDCsToGeometry(hWnd);
    }

    if (!options?.skipDialogOverlayRepaint && !(uFlags & 0x0008 /* SWP_NOREDRAW */)
        && window.visible && window.nativeClassName === '#32770'
        && (moving || resizing)) {
        finishWindowPosRepaint(hWnd);
    }

    return { moved: moving, resized: resizing };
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
function publishWindowDC(hWnd: number, hDC: number): boolean {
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
function createWindowClientDC(gdi: GDIContext, hWnd: number): number {
    const window = getWindowByHandle(hWnd);
    if (!window) {
        return gdi.createDC();
    }
    const { x, y } = getAbsoluteWindowPosition(window);
    const hdc = gdi.createSizedMemoryDC(window.width, window.height);
    if (hdc) {
        gdi.setDCWindow(hdc, hWnd);
        if (!shouldSuppressWindowOverlay(hWnd, window)) {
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
                `createWindowClientDC: suppress overlay for exclusive DDraw hwnd=0x${hWnd.toString(16)}`);
        }
    }
    return hdc;
}

const WM_ERASEBKGND_PAINT = 0x0014;

/**
 * The area USER is erasing for a window, published while its WM_ERASEBKGND is in flight.
 * Win32 hands the erase a DC clipped to the update region; the class-brush fill must
 * respect that or an InvalidateRect of one control's rect repaints the whole client.
 */
// @refuse(a WM_ERASEBKGND is in flight)
const pendingEraseRects = new Map<number, ClientRect>();

/**
 * DefWindowProc's WM_SETTEXT / WM_GETTEXT / WM_GETTEXTLENGTH (Wine defwnd.c). This is
 * the ONLY place a plain window's caption is stored or read on Win32: the API entry
 * points just send the message, so a procedure that forwards what it does not handle
 * has to land here or its window has no text at all.
 */
function defaultWindowText(
    win: WindowInfo, msg: number, wParam: number, lParam: number, mem: Uint8Array, wide: boolean,
): number {
    const WM_SETTEXT = 0x000C;
    const WM_GETTEXTLENGTH = 0x000E;
    if (msg === WM_SETTEXT) {
        if (lParam) {
            applyDefaultSetText(win, wide
                ? Marshaler.readWideString(mem, lParam)
                : readAnsiOrWideFromGuest(mem, lParam, 'ansi'));
        }
        return 1;
    }
    if (msg === WM_GETTEXTLENGTH) return win.title.length;
    if (!lParam || wParam <= 0) return 0;
    if (wide) {
        Marshaler.writeWideString(mem, lParam, win.title, wParam);
        return Math.min(win.title.length, wParam - 1);
    }
    const encoded = encodeAnsi(win.title);
    const writeLen = Math.min(encoded.length, wParam - 1);
    if (writeLen > 0) Mem.writeBytes(lParam, encoded.subarray(0, writeLen));
    Mem.writeBytes(lParam + writeLen, new Uint8Array([0]));
    return writeLen;
}

function windowClientRect(window: WindowInfo): ClientRect {
    return { left: 0, top: 0, right: window.width, bottom: window.height };
}

/** WNDCLASS.hbrBackground, still in its raw (possibly COLOR_* + 1) form. */
function getClassBackgroundBrush(window: WindowInfo): number {
    const classInfo = window.classId !== undefined
        ? getWindowClass(window.classId)
        : (window.nativeClassName ? getWindowClassByName(window.nativeClassName) : undefined);
    return (classInfo?.hbrBackground ?? 0) >>> 0;
}

/**
 * DefWindowProc's WM_ERASEBKGND. Returns nonzero when the class brush painted, which is
 * what BeginPaint's fErase contract and every guest that forwards the message expect.
 */
function eraseWindowBackground(hWnd: number, hdc: number): number {
    const window = getWindowByHandle(hWnd);
    if (!window || !hdc) return 0;
    const rect = pendingEraseRects.get(hWnd) ?? windowClientRect(window);
    return eraseWindowBackgroundWithClassBrush(hdc, getClassBackgroundBrush(window), rect) ? 1 : 0;
}

/**
 * Erase for a paint that is starting. The guest sees WM_ERASEBKGND when it has a wndproc —
 * it may answer itself, or forward to DefWindowProc and land back in eraseWindowBackground.
 * With no guest proc, USER's default is all there is, so it runs inline instead of the
 * erase silently not happening. Returns whether the caller must still send the message.
 */
function beginWindowErase(hWnd: number, window: WindowInfo, hdc: number, bounds: ClientRect | null): boolean {
    pendingEraseRects.set(hWnd, bounds ?? windowClientRect(window));
    if (resolveGuestWndProc(window)) return true;
    eraseWindowBackground(hWnd, hdc);
    pendingEraseRects.delete(hWnd);
    return false;
}

/** EndPaint's composite step: put the painted client DC on the overlay, then restamp the
 *  OS-owned controls that sit on top of it. Returns whether the blit actually landed. */
function flushPaintDCToOverlay(hWnd: number, hdc: number): boolean {
    const WS_CLIPCHILDREN = 0x02000000;
    const gdi = System.getInstance().gdiContext;
    // This is the ONE composite path that restamps guest-painted children afterwards
    // (tryEndPaintOwnerDrawChain, below), so it is the one that may let a parent without
    // WS_CLIPCHILDREN paint the ground under them the way GDI does. The chain needs the
    // window's own wndProc to run; without one nothing would repaint and the holes stay.
    const painted = getWindowByHandle(hWnd);
    const exclusions = getChildWindowExclusions(hWnd, painted?.wndProc
        ? { repaintedAfterFlush: isGuestPaintedControl }
        : undefined);
    // A window that is not EFFECTIVELY visible must not reach the screen, however
    // dutifully it paints: Win32 sends its WM_PAINT to a DC nobody sees. Without this
    // the guest's splash dialogs kept re-flushing after EndDialog had already erased
    // them, so the old splash hung behind the launcher menu for the whole session.
    // The DC itself is still filled and released normally — only the composite stops.
    const flushed = painted && (!isEffectivelyVisible(painted)
        || isWindowFullyCoveredByHigherTopLevel(painted))
        ? false
        : gdi.flushWindowMemoryDCToOverlay(
            hdc, exclusions, painted?.isSystemControl ? undefined : hWnd,
            painted ? getAncestorClipRect(painted) : null,
            !!painted && !(painted.style & WS_CLIPCHILDREN));
    if (flushed) {
        markGuestCustomPaint(hWnd);
        // OS-owned controls (statics/edits) paint on top of the guest's flushed
        // background; owner-draw buttons early-out and are drawn by the chain below.
        const win = getWindowByHandle(hWnd);
        if (win && win.children.length) repaintChildControls(hWnd);
    }
    return !!flushed;
}

/** Per-child DC plumbing for a single owner-draw button repaint (OB_Paint). */
function ownerDrawButtonDeps(): OwnerDrawDeps {
    const gdi = System.getInstance().gdiContext;
    return {
        createChildDC: (childHwnd) => createWindowClientDC(gdi, childHwnd),
        flushChildDC: (childDc) => {
            gdi.flushWindowMemoryDCToOverlay(childDc);
            gdi.releaseDC(childDc);
        },
        discardChildDC: (childDc) => gdi.releaseDC(childDc),
    };
}

/**
 * The BUTTON class proc's repaint of ONE BS_OWNERDRAW button — Wine button.c's
 * `OB_Paint`, which every WM_PAINT for such a button ends in. The DC plumbing lives
 * here (only this module can make a window client DC), so the class proc has ONE
 * spelling wherever it is reached from: the pump's WM_PAINT delivery, a subclass
 * forwarding through CallWindowProc, and RedrawWindow's paint-now branch.
 */
export function runOwnerDrawButtonPaint(
    ctx: X86Context,
    mem: Uint8Array,
    button: WindowInfo,
    thunkName: string,
    stackCleanup: number,
    directReturn?: DirectThunkReturn,
): ThunkResult | null {
    return tryRepaintOwnerDrawButton(
        ctx, mem, button, ownerDrawButtonDeps(), thunkName, stackCleanup, directReturn);
}

/**
 * DefWindowProc/DefDlgProc's WM_PAINT. Win32's default is literally `BeginPaint(&ps);
 * EndPaint(&ps);` — which is where WM_ERASEBKGND gets sent and, here, where the
 * owner-draw chain runs. A window proc that hands an unhandled WM_PAINT down its
 * subclass chain (MFC's `CWnd::Default()`) depends on landing here; a launcher whose
 * whole art is an OnEraseBkgnd blit plus CBitmapButtons draws nothing without it.
 *
 * Returns a suspended-thunk result while guest paint callbacks are in flight, or null
 * when the sequence finished inline (the caller then returns 0 as DefWindowProc does).
 *
 * `onUnpainted` is the chrome the caller draws itself when the window's own paint
 * reached the overlay with nothing. It has to be a callback because the erase is a
 * guest callback: on that path this function returns a SUSPENDED thunk and the paint
 * finishes later, so anything the caller does after the call has already missed it.
 */
export function runDefaultWindowPaint(
    ctx: any,
    mem: Uint8Array,
    hWnd: number,
    label: string,
    stackCleanup: number,
    onUnpainted?: () => void,
): ThunkResult | null {
    const window = getWindowByHandle(hWnd);
    if (!window || window.isSystemControl) return null;
    // Win32 does not re-enter WM_PAINT while WM_CREATE / WM_INITDIALOG is running.
    if (isWindowInitInProgress(hWnd)) return null;

    const system = System.getInstance();
    const callbackManager = system.process?.dispatcher?.callbackManager;
    if (!callbackManager) return null;
    const gdi = system.gdiContext;
    const hdc = createWindowClientDC(gdi, hWnd);
    if (!hdc) return null;
    gdi.markPaintDC(hdc);
    const updateBounds = getWindowUpdateBounds(hWnd);
    // No update region at all is not a Win32 state — there WM_PAINT is derived FROM the
    // region, so the message could not exist. Ours can (repaint requests that post it
    // directly), and it means a full-client repaint: erase, or a guest that draws text
    // every paint stacks glyphs on the ones the last paint left (visibly bolder).
    const fErase = consumeNeedsErase(hWnd) || updateBounds === null;
    clearWindowUpdate(hWnd);

    // Reached through CallWindowProc from a subclass chain, this thunk IS the callback —
    // its return address is a callback stub, so every guest step below has to resume
    // through this thunk's own RET N instead of consuming the outer frame.
    const thunkReturnAddr =
        new DataView(mem.buffer, mem.byteOffset, mem.byteLength).getUint32(ctx.esp, true) >>> 0;
    const stubRange = callbackManager.getStubPoolRange();
    const directReturn = thunkReturnAddr >= stubRange.base && thunkReturnAddr < stubRange.end
        ? { returnAddr: thunkReturnAddr, postEsp: (ctx.esp + 4 + stackCleanup) >>> 0 }
        : undefined;
    if (paintTraceEnabled) logBeginEndPaint('BeginPaint', hWnd,
        `via=${label} hdc=0x${hdc.toString(16)} fErase=${fErase ? 1 : 0}`);

    // Background + controls are one frame; each control is a guest callback, so without
    // the hold a compositor samples the middle of the sequence.
    gdi.beginOverlayPublish();
    let holdReleased = false;
    const releaseHold = (): void => {
        if (holdReleased) return;
        holdReleased = true;
        gdi.endOverlayPublish();
    };

    /** The EndPaint half: composite, then let the guest draw the controls it owns. */
    const endPaint = (frameId?: number): ThunkResult | null => {
        pendingEraseRects.delete(hWnd);
        try {
            const flushed = flushPaintDCToOverlay(hWnd, hdc);
            gdi.releaseDC(hdc);
            markWindowPaintCycleRan(hWnd);
            if (paintTraceEnabled) logBeginEndPaint('EndPaint', hWnd,
                `via=${label} hdc=0x${hdc.toString(16)} flush=${flushed ? 1 : 0}`);
            // Nothing of the window's OWN client reached the overlay — its proc answered
            // WM_ERASEBKGND without drawing (the classic no-flicker TRUE), or painted
            // nothing. In Win32 that costs the window its background and NOTHING else:
            // its child controls are separate windows that receive their own WM_PAINT and
            // paint themselves regardless. On a flat overlay only the parent's composite
            // carries them, so without this a dialog like that is wholly invisible.
            if (!flushed) onUnpainted?.();
            const odWin = flushed ? getWindowByHandle(hWnd) : undefined;
            if (odWin) {
                const chain = tryEndPaintOwnerDrawChain(ctx, mem, hWnd, odWin, {
                    createChildDC: (childHwnd) => createWindowClientDC(gdi, childHwnd),
                    flushChildDC: (childDc) => {
                        gdi.flushWindowMemoryDCToOverlay(childDc);
                        gdi.releaseDC(childDc);
                    },
                    discardChildDC: (childDc) => gdi.releaseDC(childDc),
                    onComplete: () => {
                        // The chain draws through GUEST callbacks, so its tiles land after
                        // the flush that already re-stamped the popups above this window.
                        // The overlay is flat, so those tiles sit on top of a modal they
                        // must never touch — restamp again, inside the publish hold.
                        restampOwnedPopups(hWnd);
                        releaseHold();
                    },
                }, stackCleanup, frameId, directReturn);
                // The chain took its own hold and releases ours via onComplete.
                if (chain) return chain;
            }
        } catch (err) {
            Logger.error(LogCategory.USER32, `${label}: default paint failed — ${err}`);
        }
        releaseHold();
        return null;
    };

    if (fErase && beginWindowErase(hWnd, window, hdc, updateBounds)) {
        // The frame the erase suspension saved; the owner-draw chain reuses it rather
        // than saving a second one from an ESP that no longer belongs to this thunk.
        // It stays 0 on the nested (directThunkReturn) path, where the live frame is an
        // outer callback's and the chain must not touch it.
        let eraseFrameId = 0;
        const sync = trySuspendForSyncWindowMessage(
            ctx, hWnd, WM_ERASEBKGND_PAINT, hdc, 0, `${label}:erase`, stackCleanup,
            // The erase answered; finish the paint. Returning null keeps this thunk
            // suspended for the owner-draw chain the EndPaint half just started.
            () => (endPaint(eraseFrameId || undefined) ? null : 0),
            undefined, directReturn,
        );
        if (sync.suspended) {
            eraseFrameId = sync.frameId;
            return {
                value: 0,
                suspendedForCallback: true,
                callbackId: sync.callbackId,
                stackCleanup,
                skipStackCheck: true,
                preserveCallbackReturnAddress: sync.reusedFrame,
            };
        }
    }
    return endPaint();
}

/**
 * DefWindowProc, reachable from the dialog manager. Wine's DEFDLG_Proc ends in
 * DefWindowProc for every message it does not consume, and WM_MOVE / WM_SIZE are
 * generated ONLY there (out of WM_WINDOWPOSCHANGED) — so a dialog that is
 * repositioned after creation learns it moved by no other route.
 */
type SyncWndProcImpl = (ctx: X86Context, mem: Uint8Array, args: number[]) => number | ThunkResult;

// @transient(wiring set at module init)
let defWindowProcImpl: SyncWndProcImpl | null = null;

export function defaultWindowProc(
    ctx: X86Context, mem: Uint8Array, args: number[],
): number | ThunkResult {
    return defWindowProcImpl ? defWindowProcImpl(ctx, mem, args) : 0;
}

// ---------------------------------------------------------------------------
// DefWindowProc's WM_SETCURSOR (WM_SETCURSOR docs; Wine win32u/defwnd.c as reference).
//
//   wParam        = the window the cursor is OVER (hwndHit) — not the receiver.
//   LOWORD lParam = hit-test code, HIWORD lParam = the mouse message that provoked it.
//
// The order is load-bearing. A sizing border answers with its own cursor and stops. Every
// other code offers the message to the PARENT first (children only, desktop excluded) and
// stops if the parent claims it — that is how a dialog manages the pointer over its
// controls. Only when the parent declines does the HIT window's class cursor apply, and a
// NULL class cursor means DefWindowProc does nothing at all, never "hide the pointer".
// The function returns FALSE in every case but those two claims.
// ---------------------------------------------------------------------------

const HTCLIENT_DWP = 1;
const HTSIZEFIRST = 10; // HTLEFT
const HTSIZELAST = 17;  // HTBOTTOMRIGHT

/** IDC_* per sizing hit code, HTLEFT..HTBOTTOMRIGHT in order (WM_NCHITTEST / LoadCursor docs). */
const SIZE_BORDER_CURSORS = [
    IDC_SIZEWE,   // HTLEFT
    IDC_SIZEWE,   // HTRIGHT
    IDC_SIZENS,   // HTTOP
    IDC_SIZENWSE, // HTTOPLEFT
    IDC_SIZENESW, // HTTOPRIGHT
    IDC_SIZENS,   // HTBOTTOM
    IDC_SIZENESW, // HTBOTTOMLEFT
    IDC_SIZENWSE, // HTBOTTOMRIGHT
];

/** Windows whose parent WM_SETCURSOR offer is out with the guest. */
// @refuse(a WM_SETCURSOR forward to a parent window is in flight)
const setCursorForwardInFlight = new Set<number>();

/** Bundle-switch reset: hwnds are recycled, so an unfinished offer must not outlive them. */
export function resetWindowMessageForwardState(): void {
    setCursorForwardInFlight.clear();
}

/** The parent send DefWindowProc's WM_SETCURSOR owes, and how to finish once it answers. */
export interface SetCursorParentForward {
    /** Parent hwnd that must receive WM_SETCURSOR before any class cursor applies. */
    forwardTo: number;
    /** Resume with the parent's LRESULT; the result is DefWindowProc's own. */
    onParentResult: (lResult: number) => number;
}

/** The class cursor of the window the pointer is over, 0 when the class declares none. */
function classCursorOf(win: WindowInfo): number {
    const classInfo = win.classId !== undefined
        ? getWindowClass(win.classId)
        : (win.nativeClassName ? getWindowClassByName(win.nativeClassName) : undefined);
    return (classInfo?.hCursor ?? 0) >>> 0;
}

/**
 * A parent whose procedure is a guest address has to be SENT to for real; one running our
 * own DefWindowProc/DefDlgProc thunk is walked here instead, because a round trip through
 * the guest would only arrive back in this function.
 */
function parentNeedsGuestSend(win: WindowInfo): boolean {
    const proc = (win.wndProc ?? 0) >>> 0;
    if (!proc || isSentinelWndProc(proc)) return false;
    if (proc === getDefWindowProcAddress() || proc === getDefDlgProcAddress()) return false;
    return !(win.isSystemControl && !win.wndProcSubclassed);
}

/** A Win64 WNDPROC cannot be stored in the i386 window record. */
type CursorWindow = Pick<WindowInfo, "style" | "parent">;
export interface WindowCursorSource<T extends CursorWindow> {
    getWindow(hwnd: number): T | undefined;
    classCursor(win: T): number;
    needsGuestSend(win: T): boolean;
}

const user32CursorSource: WindowCursorSource<WindowInfo> = Object.freeze({
    getWindow: (hwnd: number) => windows.get(hwnd),
    classCursor: classCursorOf,
    needsGuestSend: parentNeedsGuestSend,
});

/** Each ABI owns its callback and return sequence. The cursor decision is shared. */
export function defWindowProcSetCursor<T extends CursorWindow>(
    hWnd: number, wParam: number, lParam: number, source?: WindowCursorSource<T>,
): number | SetCursorParentForward {
    return source ? planCursor(source, hWnd, wParam, lParam, 0)
        : planCursor(user32CursorSource, hWnd, wParam, lParam, 0);
}

function planCursor<T extends CursorWindow>(
    source: WindowCursorSource<T>, hWnd: number, wParam: number, lParam: number, depth: number,
): number | SetCursorParentForward {
    const codeHT = (lParam << 16) >> 16;      // signed LOWORD (HTERROR/HTNOWHERE are < 0)
    const trigger = (lParam >>> 16) & 0xFFFF;
    const hwndHit = wParam >>> 0;

    if (trigger !== 0 && codeHT >= HTSIZEFIRST && codeHT <= HTSIZELAST) {
        installCursorAndUpdateHostVisibility(
            getSystemCursorHandle(SIZE_BORDER_CURSORS[codeHT - HTSIZEFIRST]));
        return 1;
    }

    /** What runs once no ancestor has claimed the message. Always answers FALSE. */
    const applyDefault = (): number => {
        if (trigger === 0) {
            installCursorAndUpdateHostVisibility(getSystemCursorHandle(IDC_ARROW));
            return 0;
        }
        const hit = source.getWindow(hwndHit);
        if (!hit) return 0;
        if (codeHT === HTCLIENT_DWP) {
            const classCursor = source.classCursor(hit);
            // A NULL class cursor is not an instruction to hide: DefWindowProc leaves the
            // pointer exactly as it found it (WNDCLASS.hCursor docs: with a NULL class
            // cursor the application must set the shape itself).
            if (classCursor !== 0) installCursorAndUpdateHostVisibility(classCursor);
            return 0;
        }
        // Every non-client code the sizing branch did not take: the plain arrow.
        installCursorAndUpdateHostVisibility(getSystemCursorHandle(IDC_ARROW));
        return 0;
    };

    const win = source.getWindow(hWnd >>> 0);
    const WS_CHILD_DWP = 0x40000000;
    const parentHwnd = (win && (win.style & WS_CHILD_DWP) !== 0) ? ((win.parent ?? 0) >>> 0) : 0;
    // GetChildParent is NULL for a non-child and the desktop is excluded by name; a
    // self-parented window would spin the walk, and so would a tree cycle a SetParent
    // built, which is what the depth bound is for.
    if (!parentHwnd || parentHwnd === (hWnd >>> 0) || depth >= 32) return applyDefault();
    const parentWin = source.getWindow(parentHwnd);
    if (!parentWin) return applyDefault();

    /** The parent claimed it (any nonzero) → TRUE and no class cursor. */
    const afterParent = (lResult: number): number => (lResult !== 0 ? 1 : applyDefault());

    if (source.needsGuestSend(parentWin)) {
        return { forwardTo: parentHwnd, onParentResult: afterParent };
    }
    const inner = planCursor(source, parentHwnd, wParam, lParam, depth + 1);
    if (typeof inner === 'number') return afterParent(inner);
    return {
        forwardTo: inner.forwardTo,
        onParentResult: (l) => afterParent(inner.onParentResult(l)),
    };
}

export function createWindowExports(): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};

    // CW_USEDEFAULT is 0x80000000, which as a signed 32-bit int is -2147483648
    const CW_USEDEFAULT = 0x80000000 | 0; // Force signed representation
    const WM_SIZE = 0x0005;
    const WM_SHOWWINDOW = 0x0018;
    const WM_PAINT = 0x000F;
    const SIZE_RESTORED = 0;

    function isCwUseDefault(val: number): boolean {
        return (val | 0) === CW_USEDEFAULT || (val >>> 0) === 0x80000000;
    }

    function resolveSize(width: number, height: number): { width: number; height: number } {
        const w = (width === 0 || isCwUseDefault(width)) ? 800 : width;
        const h = (height === 0 || isCwUseDefault(height)) ? 600 : height;
        return { width: Math.max(1, w), height: Math.max(1, h) };
    }

    const makeLParam = (lo: number, hi: number): number =>
        (((lo & 0xFFFF) | ((hi & 0xFFFF) << 16)) >>> 0);

    const postInitialVisibleWindowMessages = (windowInfo: WindowInfo): void => {
        if (!windowInfo.visible) return;
        const system = System.getInstance();

        // A top-level window created VISIBLE becomes the active window — Win32 activates
        // it as part of showing it — and hears the activation chain. Announcing only to a
        // window that is ALREADY active would silently skip a main window born after a
        // splash/launcher one. WS_EX_NOACTIVATE is the documented opt-out.
        const WS_EX_NOACTIVATE = 0x08000000;
        const WS_CHILD_STYLE = 0x40000000;
        const activatable = (windowInfo.style & WS_CHILD_STYLE) === 0
            && ((windowInfo.exStyle ?? 0) & WS_EX_NOACTIVATE) === 0;
        if (activatable && !windowInfo.createSyncActivationDelivered) {
            if (system.windowManager.getActiveHwnd() === windowInfo.handle) {
                postInitialActivationMessages(windowInfo.handle);
            } else {
                activateTopLevelWindow(windowInfo.handle);
            }
        }

        if (!windowInfo.createSyncVisibleDelivered) {
            system.windowManager.postMessage(windowInfo.handle, WM_SHOWWINDOW, 1, 0);
            system.windowManager.postMessage(
                windowInfo.handle,
                WM_SIZE,
                SIZE_RESTORED,
                makeLParam(windowInfo.width, windowInfo.height)
            );
        }
        // A window born visible is entirely invalid AND needs erasing — the update region
        // is what carries that to BeginPaint. Posting WM_PAINT alone delivers a paint whose
        // fErase is FALSE, so the class brush never runs and the client keeps whatever the
        // screen held (on a DirectDraw primary, the raw surface).
        invalidateWindow(windowInfo.handle, null, true);
        system.windowManager.postMessage(windowInfo.handle, WM_PAINT, 0, 0);
    };

    /** Win32: WM_SHOWWINDOW/WM_SIZE/WM_PAINT follow WM_CREATE, not precede it. */
    const finishCreateWindowCallbacks = (windowInfo: WindowInfo): number => {
        windowInfo.createInProgress = false;
        postInitialVisibleWindowMessages(windowInfo);
        return windowInfo.handle;
    };

    function createInternal(
        className: string | number,
        windowName: string,
        dwStyle: number,
        dwExStyle: number,
        X: number,
        Y: number,
        nWidth: number,
        nHeight: number,
        hWndParent: number,
        hMenu: number,
        hInstance: number,
        lpParam: number
    ): WindowInfo | null {
        // Find class
        let classInfo: any;
        let classId: number | undefined;

        if (typeof className === 'number') {
            classId = className;
            classInfo = getWindowClass(classId);
        } else {
            classInfo = getWindowClassByName(className);
        }

        if (!classInfo && typeof className === 'string') {
            ensureAnimateControlClasses();
            classInfo = getWindowClassByName(className);
        }

        // An empty class name can never name a registered class: CreateWindowEx fails with
        // ERROR_CANNOT_FIND_WND_CLASS (Wine WIN_CreateWindowEx). Apps that fill a fixed control
        // table create the unused slots this way and rely on the NULL HWND; a placeholder window
        // there is an invisible-in-intent top-level window covering the app's own dialog.
        if (!classInfo && className === '') {
            Logger.warn(LogCategory.USER32, `CreateWindowEx: class ${JSON.stringify(className)} is not registered`);
            System.getInstance().scheduler.setLastError(ERROR_CANNOT_FIND_WND_CLASS);
            return null;
        }

        if (classId === undefined && typeof className === 'string') classId = getWindowClassId(className);

        if (!classInfo && typeof className === 'string') {
            // A named class we do not implement is a missing implementation, not an app
            // error; the placeholder keeps the gap visible in the log.
            Logger.warn(LogCategory.USER32, `CreateWindowEx: class "${className}" not found, using dummy`);
            classInfo = { lpfnWndProc: 0 };
        }

        // Built-in user32 control class (Button/Static/Edit/...) not shadowed by an
        // app-registered class: create a JS-driven system control, same machinery as
        // dialog-template children.
        const builtinDescr = (typeof className === 'string' && classInfo?.isBuiltinSystemClass)
            ? getBuiltinSystemClass(className)
            : undefined;

        const WS_CHILD = 0x40000000;
        const isChildWindow = (dwStyle & WS_CHILD) !== 0;

        // CW_USEDEFAULT / zero-size defaults are a top-level concept; a child control
        // keeps its requested size (games create 0-sized or tiny controls on purpose).
        const outerSize = (builtinDescr && isChildWindow)
            ? { width: Math.max(0, nWidth | 0), height: Math.max(0, nHeight | 0) }
            : resolveSize(nWidth, nHeight);

        const size = clientSizeFromCreateWindow(
            dwStyle, dwExStyle, hMenu, outerSize.width, outerSize.height);

        const resolvedClassName = typeof className === 'string'
            ? (builtinDescr?.name ?? className)
            : (classInfo?.className ?? 'Static');

        // Create in system WindowManager FIRST to get the canonical hwnd
        // This ensures hwnd is consistent between shared-state and WindowManager.
        // Honor the real X,Y for CHILD windows — their coords are relative to the parent
        // client, which is exactly our render-surface origin. Top-level windows stay at (0,0):
        // we render a single app surface, so on-screen placement is irrelevant and forcing 0,0
        // avoids a raw CW_USEDEFAULT (0x80000000) landing the window far off-surface.
        // The HL menu banner (SysAnimate32 "logo.avi", WS_CHILD) is created via CreateWindowExA
        // with a non-zero Y and never MoveWindow'd — discarding its Y pinned it to the top
        // instead of over the title. (Owner-draw buttons survive the old 0,0 because HL
        // MoveWindows them afterward, which overrides this.)
        const xUseDefault = (X | 0) === (0x80000000 | 0) || (X >>> 0) === 0x80000000;
        const yUseDefault = (Y | 0) === (0x80000000 | 0) || (Y >>> 0) === 0x80000000;
        // A tool window (a splash screen, a floating palette) is never that app surface, so it
        // stands where the program put it.
        const WS_EX_TOOLWINDOW = 0x80;
        const isPlaced = isChildWindow || (dwExStyle & WS_EX_TOOLWINDOW) !== 0;
        const resolvedX = (isPlaced && !xUseDefault) ? (X | 0) : 0;
        const resolvedY = (isPlaced && !yUseDefault) ? (Y | 0) : 0;

        const hwnd = System.getInstance().windowManager.createWindow(
            resolvedClassName,
            windowName,
            dwStyle,
            dwExStyle,
            resolvedX,
            resolvedY,
            size.width,
            size.height,
            hWndParent,
            hMenu,
            hInstance,
            lpParam
        );

        const windowInfo: WindowInfo = {
            handle: hwnd, // Use hwnd from WindowManager
            classId,
            title: windowName,
            style: dwStyle,
            exStyle: System.getInstance().windowManager.getWindow(hwnd)?.exStyle ?? dwExStyle,
            x: resolvedX,
            y: resolvedY,
            width: size.width,
            height: size.height,
            hMenu: ((dwStyle & 0x40000000) === 0 && hMenu) ? hMenu : undefined,
            controlId: controlIdFromCreateWindow(dwStyle, hMenu),
            // Never self-parent: a window whose parent handle equals its own (or the
            // desktop pseudo-handle) is top-level. Self-parenting would form a cycle in
            // the window tree and spin getAbsoluteWindowPosition forever.
            parent: (hWndParent && hWndParent !== hwnd && hWndParent !== DESKTOP_HWND) ? hWndParent : undefined,
            children: [],
            visible: (dwStyle & 0x10000000) !== 0,  // WS_VISIBLE
            wndProc: classInfo?.lpfnWndProc ?? 0,
            userData: 0,
            createParam: lpParam >>> 0,
            cbWndExtra: classInfo?.cbWndExtra ?? 0,
            extraBytes: classInfo?.cbWndExtra ? new Uint32Array(Math.ceil(classInfo.cbWndExtra / 4)) : undefined,
            nativeClassName: resolvedClassName,
        };

        // user32 builtins expose controlClass via BuiltinSystemClass; comctl32
        // classes (SysListView32, …) carry it on the registerBuiltinClass info.
        const controlClass = builtinDescr?.controlClass ?? classInfo?.controlClass;
        if (controlClass) {
            windowInfo.isSystemControl = true;
            windowInfo.systemControlClass = controlClass;
            windowInfo.externalPaintManaged = !!classInfo?.externalPaintManaged;
            windowInfo.fontHandle = windows.get(hWndParent)?.fontHandle;
            // comctl registerBuiltinClass leaves lpfnWndProc=0; system controls
            // need DefWindowProc so DispatchMessage / subclass forward works.
            if (!windowInfo.wndProc) {
                windowInfo.wndProc = getDefWindowProcAddress();
            }
            // The combobox's create-time sizing: cy is the height WITH the dropped list,
            // the window itself is the closed box (same rule as a dialog template's).
            applyComboBoxClosedHeight(windowInfo);
        }

        windows.set(windowInfo.handle, windowInfo);

        // Add to parent's children list
        if (hWndParent) {
            const parent = windows.get(hWndParent);
            if (parent) {
                // children[] is the Z-order sibling list (index 0 = topmost; see
                // WindowInfo.children). CreateWindowEx links a new CHILD at the BOTTOM
                // of it (Wine win32u create_window links children at HWND_BOTTOM; on
                // Windows a dialog's tab order follows its template order), so
                // children come out in CREATION order — which is what makes template
                // order the tab/WS_GROUP order. An owned popup is not really a sibling
                // of the owner's children at all (Win32 keeps it in the desktop's list,
                // above its owner); appending is what puts it above them here.
                parent.children.push(windowInfo.handle);
                // A visible plain window gaining its first system control while the
                // game owns the screen becomes an overlay candidate (controls are
                // usually created AFTER the parent was shown).
                if (windowInfo.isSystemControl) {
                    noteDialogOverlayCandidate(parent);
                }
            }
        }

        Logger.log(LogCategory.USER32, `Created window ${windowInfo.handle} (${windowInfo.width}x${windowInfo.height}) at (${resolvedX},${resolvedY}) reqXY=(${X | 0},${Y | 0}) child=${isChildWindow ? 1 : 0}`);

        return windowInfo;
    }

    /**
     * Shared callback chain for CreateWindowExA/W.
     * Phases: CBT hooks (0..N-1), WM_NCCREATE (N), WM_CREATE (N+1).
     * When no CBT hooks are registered, phase starts at N — identical to previous behavior.
     */
    function fireCreateWindowCallbacks(
        ctx: any, windowInfo: WindowInfo,
        lpParam: number, hInstance: number, hMenu: number, hWndParent: number,
        dwStyle: number, lpWindowName: number, lpClassName: number, dwExStyle: number,
        label: string,
    ): any {
        const system = System.getInstance();
        const callbackManager = system.process?.dispatcher?.callbackManager;

        // Gather CBT hooks — only allocate if needed
        const cbtHooks = callbackManager ? getHooksOfType(WH_CBT) : [];
        const totalCbtHooks = cbtHooks.length;

        // JS-driven system controls have a DefWindowProc thunk wndProc; WM_NCCREATE /
        // WM_CREATE into it is a guest round-trip for a no-op (dialog children skip it
        // the same way). CBT hooks still fire below when present.
        const hasGuestCreateProc = !!windowInfo.wndProc && !windowInfo.isSystemControl;
        if (!windowInfo.visible && (windowInfo.style & (0x40000000 | 0x80000000)) === 0) windowInfo.sizeMovePending = true;

        if (!callbackManager || (!hasGuestCreateProc && totalCbtHooks === 0)) {
            postInitialVisibleWindowMessages(windowInfo);
            return windowInfo.handle;
        }

        windowInfo.createInProgress = true;

        // Allocate CREATESTRUCT (48 bytes)
        const createStruct = system.process!.memory.alloc(48, "HEAP", "rw");
        Mem.writeUint32(createStruct + 0, lpParam >>> 0);
        Mem.writeUint32(createStruct + 4, hInstance >>> 0);
        Mem.writeUint32(createStruct + 8, hMenu >>> 0);
        Mem.writeUint32(createStruct + 12, hWndParent >>> 0);
        Mem.writeUint32(createStruct + 16, windowInfo.height >>> 0);
        Mem.writeUint32(createStruct + 20, windowInfo.width >>> 0);
        Mem.writeUint32(createStruct + 24, windowInfo.y >>> 0);
        Mem.writeUint32(createStruct + 28, windowInfo.x >>> 0);
        Mem.writeUint32(createStruct + 32, dwStyle >>> 0);
        Mem.writeUint32(createStruct + 36, lpWindowName >>> 0);
        Mem.writeUint32(createStruct + 40, lpClassName >>> 0);
        Mem.writeUint32(createStruct + 44, dwExStyle >>> 0);

        // Allocate CBT_CREATEWND (8 bytes) if CBT hooks exist
        let cbtCreateWndPtr = 0;
        if (totalCbtHooks > 0) {
            cbtCreateWndPtr = system.process!.memory.alloc(8, "HEAP", "rw");
            Mem.writeUint32(cbtCreateWndPtr + 0, createStruct);  // lpcs → CREATESTRUCT*
            Mem.writeUint32(cbtCreateWndPtr + 4, 0);             // hwndInsertAfter = HWND_TOP
        }

        const WM_NCCREATE = 0x0081;
        const WM_CREATE = 0x0001;
        Logger.log(LogCategory.USER32,
            `${label}: cbtHooks=${totalCbtHooks} hwnd=0x${windowInfo.handle.toString(16)} wndProc=0x${windowInfo.wndProc.toString(16)}`);

        const stackCleanup = 12 * 4;
        const frameId = callbackManager.saveSuspendedThunkContext(ctx, stackCleanup, label);
        if (!frameId) {
            Logger.error(LogCategory.USER32, `${label}: failed to save suspended thunk context`);
            return 0;
        }

        // Phase layout: 0..totalCbtHooks-1 = CBT hooks, totalCbtHooks = WM_NCCREATE, totalCbtHooks+1 = WM_CREATE
        let phase = 0;
        let activationSteps: ActivationStep[] = [];
        let activationIndex = 0;
        const completeThunk = (_ret: number): number | null => {
            if (phase < totalCbtHooks) {
                // More CBT hooks to fire
                phase++;
                if (phase < totalCbtHooks) {
                    try {
                        callbackManager.invokeCallback(
                            cbtHooks[phase].lpfn,
                            [HCBT_CREATEWND, windowInfo.handle, cbtCreateWndPtr],
                            0,
                            completeThunk,
                            false,
                            `${label}:CBT_${phase}`,
                            frameId
                        );
                        return null;
                    } catch (e) {
                        Logger.warn(LogCategory.USER32, `${label}: CBT hook ${phase} invoke failed: ${e}`);
                        // Fall through to WM_NCCREATE
                    }
                }
                // Fall through: all CBT hooks done, now WM_NCCREATE
            }

            if (phase <= totalCbtHooks && hasGuestCreateProc) {
                // WM_NCCREATE phase
                phase = totalCbtHooks + 1;
                try {
                    callbackManager.invokeCallback(
                        windowInfo.wndProc,
                        [windowInfo.handle, WM_NCCREATE, 0, createStruct],
                        0,
                        completeThunk,
                        false,
                        `${label}:WM_NCCREATE`,
                        frameId
                    );
                    return null;
                } catch (e) {
                    Logger.warn(LogCategory.USER32, `${label}: WM_NCCREATE invoke failed: ${e}`);
                    windowInfo.createInProgress = false;
                    return windowInfo.handle;
                }
            }

            if (phase === totalCbtHooks + 1 && hasGuestCreateProc) {
                // WM_CREATE phase
                phase = totalCbtHooks + 2;
                try {
                    callbackManager.invokeCallback(
                        windowInfo.wndProc,
                        [windowInfo.handle, WM_CREATE, 0, createStruct],
                        0,
                        completeThunk,
                        false,
                        `${label}:WM_CREATE`,
                        frameId
                    );
                    return null;
                } catch (e) {
                    Logger.warn(LogCategory.USER32, `${label}: WM_CREATE invoke failed: ${e}`);
                    windowInfo.createInProgress = false;
                    return windowInfo.handle;
                }
            }

            // Win32 CreateWindowEx(WS_VISIBLE) delivers WM_SHOWWINDOW/WM_SIZE synchronously
            // BEFORE returning, after WM_CREATE; only WM_PAINT arrives via the queue.
            // Deliver them here for guest-proc windows — including system controls
            // subclassed by a CBT hook above — so post-Create guest code observes the WM_SIZE
            // side effects in real user32 order (a deferred WM_SIZE lands AFTER the caller's
            // post-Create setup and can wipe its state).
            const guestVisibleProc = windowInfo.visible
                && !!windowInfo.wndProc
                && (!windowInfo.isSystemControl || !!windowInfo.wndProcSubclassed)
                && !isSentinelWndProc(windowInfo.wndProc);

            if (phase < totalCbtHooks + 3) {
                phase = totalCbtHooks + 3;
                if (guestVisibleProc) {
                    windowInfo.createSyncVisibleDelivered = true;
                    try {
                        callbackManager.invokeCallback(
                            windowInfo.wndProc,
                            [windowInfo.handle, WM_SHOWWINDOW, 1, 0],
                            0,
                            completeThunk,
                            false,
                            `${label}:WM_SHOWWINDOW`,
                            frameId
                        );
                        return null;
                    } catch (e) {
                        Logger.warn(LogCategory.USER32, `${label}: WM_SHOWWINDOW invoke failed: ${e}`);
                    }
                }
            }

            if (phase < totalCbtHooks + 4) {
                phase = totalCbtHooks + 4;
                if (guestVisibleProc) {
                    windowInfo.createSyncVisibleDelivered = true;
                    try {
                        callbackManager.invokeCallback(
                            windowInfo.wndProc,
                            [windowInfo.handle, WM_SIZE, SIZE_RESTORED,
                                makeLParam(windowInfo.width, windowInfo.height)],
                            0,
                            completeThunk,
                            false,
                            `${label}:WM_SIZE`,
                            frameId
                        );
                        return null;
                    } catch (e) {
                        Logger.warn(LogCategory.USER32, `${label}: WM_SIZE invoke failed: ${e}`);
                    }
                }
            }

            // Win32 ACTIVATES the window it shows: WM_ACTIVATEAPP/WM_NCACTIVATE/WM_ACTIVATE/
            // WM_SETFOCUS are SENT from inside CreateWindowEx, not queued (`__noSyncCreateActivation`
            // restores the old queued behaviour, which is the A/B for this). Sent vs posted is
            // load-bearing, not cosmetic: an activation handler that pokes engine subsystems
            // sees them absent here (correct — nothing is initialized yet), whereas a queued
            // copy is dispatched at the app's FIRST pump, which for a game that loads for
            // half a minute before pumping lands after those subsystems came up and replays a
            // full alt-tab-return path in the middle of the boot.
            if (phase < totalCbtHooks + 5) {
                phase = totalCbtHooks + 5;
                const WS_EX_NOACTIVATE = 0x08000000;
                const WS_CHILD_STYLE = 0x40000000;
                const activatable = (windowInfo.style & WS_CHILD_STYLE) === 0
                    && ((windowInfo.exStyle ?? 0) & WS_EX_NOACTIVATE) === 0;
                if (guestVisibleProc && activatable
                    && !(globalThis as { __noSyncCreateActivation?: boolean }).__noSyncCreateActivation
                    && System.getInstance().windowManager.getActiveHwnd() === windowInfo.handle) {
                    activationSteps = buildInitialActivationSteps(windowInfo.handle, windowInfo.wndProc);
                    windowInfo.createSyncActivationDelivered = true;
                    markActivationDelivered(windowInfo.handle);
                }
            }

            while (activationIndex < activationSteps.length) {
                const step = activationSteps[activationIndex++];
                try {
                    callbackManager.invokeCallback(
                        step.wndProc,
                        [step.hwnd, step.msg, step.wParam, step.lParam],
                        0,
                        completeThunk,
                        false,
                        `${label}:activation:${step.msg.toString(16)}`,
                        frameId
                    );
                    return null;
                } catch (e) {
                    Logger.warn(LogCategory.USER32, `${label}: activation msg 0x${step.msg.toString(16)} invoke failed: ${e}`);
                }
            }

            return finishCreateWindowCallbacks(windowInfo);
        };

        // Kick off: first CBT hook or WM_NCCREATE if no hooks
        if (totalCbtHooks > 0) {
            const first = callbackManager.invokeCallback(
                cbtHooks[0].lpfn,
                [HCBT_CREATEWND, windowInfo.handle, cbtCreateWndPtr],
                0,
                completeThunk,
                false,
                `${label}:CBT_0`,
                frameId
            );
            return { value: windowInfo.handle, suspendedForCallback: true, callbackId: first.callbackId, stackCleanup };
        } else if (hasGuestCreateProc) {
            // No CBT hooks — start directly with WM_NCCREATE (phase = totalCbtHooks = 0)
            phase = totalCbtHooks; // = 0, will match `phase <= totalCbtHooks` in completeThunk
            const first = callbackManager.invokeCallback(
                windowInfo.wndProc,
                [windowInfo.handle, WM_NCCREATE, 0, createStruct],
                0,
                completeThunk,
                false,
                `${label}:WM_NCCREATE`,
                frameId
            );
            // Advance phase so completeThunk enters WM_CREATE next
            phase = totalCbtHooks + 1;
            return { value: windowInfo.handle, suspendedForCallback: true, callbackId: first.callbackId, stackCleanup };
        }

        return windowInfo.handle;
    }

    exports['CreateWindowExA'] = (ctx, mem, args) => {
        const dwExStyle = args[0];
        const lpClassName = args[1];
        const lpWindowName = args[2];
        const dwStyle = args[3];
        const X = args[4];
        const Y = args[5];
        const nWidth = args[6];
        const nHeight = args[7];
        const hWndParent = args[8];
        const hMenu = args[9];
        const hInstance = args[10];
        const lpParam = args[11];

        const className = (lpClassName > 0 && lpClassName < 0x10000) ? lpClassName : Marshaler.readString(mem, lpClassName);
        const windowName = Marshaler.readString(mem, lpWindowName);

        Logger.log(LogCategory.USER32, `CreateWindowExA("${className}", "${windowName}", 0x${dwStyle.toString(16)})`);

        const windowInfo = createInternal(className, windowName, dwStyle, dwExStyle, X, Y, nWidth, nHeight, hWndParent, hMenu, hInstance, lpParam);
        if (!windowInfo) return 0;
        if (!hWndParent && (windowName || windowInfo.visible)) {
            System.getInstance().notifyWindowTitle(windowName, 'CreateWindowEx', windowInfo.visible);
        }

        return fireCreateWindowCallbacks(ctx, windowInfo, lpParam, hInstance, hMenu, hWndParent, dwStyle, lpWindowName, lpClassName, dwExStyle, 'CreateWindowExA');
    };

    exports['CreateWindowExW'] = (ctx, mem, args) => {
        const dwExStyle = args[0];
        const lpClassName = args[1];
        const lpWindowName = args[2];
        const dwStyle = args[3];
        const X = args[4];
        const Y = args[5];
        const nWidth = args[6];
        const nHeight = args[7];
        const hWndParent = args[8];
        const hMenu = args[9];
        const hInstance = args[10];
        const lpParam = args[11];

        const className = (lpClassName > 0 && lpClassName < 0x10000) ? lpClassName : Marshaler.readWideString(mem, lpClassName);
        const windowName = Marshaler.readWideString(mem, lpWindowName);

        Logger.log(LogCategory.USER32, `CreateWindowExW("${className}", "${windowName}", 0x${dwStyle.toString(16)})`);

        const windowInfo = createInternal(className, windowName, dwStyle, dwExStyle, X, Y, nWidth, nHeight, hWndParent, hMenu, hInstance, lpParam);
        if (!windowInfo) return 0;
        if (!hWndParent && (windowName || windowInfo.visible)) {
            System.getInstance().notifyWindowTitle(windowName, 'CreateWindowEx', windowInfo.visible);
        }

        return fireCreateWindowCallbacks(ctx, windowInfo, lpParam, hInstance, hMenu, hWndParent, dwStyle, lpWindowName, lpClassName, dwExStyle, 'CreateWindowExW');
    };

    // DestroyWindow - destroys the specified window
    exports['DestroyWindow'] = (ctx, mem, args) => {
        const hWnd = args[0];
        Logger.log(LogCategory.USER32, `DestroyWindow(0x${hWnd.toString(16)})`);

        const windowInfo = windows.get(hWnd);
        if (!windowInfo) {
            Logger.verbose(LogCategory.USER32, `DestroyWindow: window 0x${hWnd.toString(16)} already destroyed`);
            return 1;
        }
        if (windowInfo.pendingDestroy) {
            // Already torn down once (e.g. parent's child-loop ran, then the guest calls
            // DestroyWindow on the same child) — its WM_DESTROY/WM_NCDESTROY are already
            // queued; don't double-post.
            return 1;
        }

        clearAnimateState(hWnd);
        clearMciWndState(hWnd);

        // Win32: DestroyWindow SYNCHRONOUSLY sends WM_DESTROY, destroys children, then
        // WM_NCDESTROY — MFC's CWnd::OnNcDestroy (on WM_NCDESTROY) detaches the CWnd from
        // afxMapHWND. We must deliver these synchronously (re-entering the guest) BEFORE
        // DestroyWindow returns, so MFC detaches before any later queued message (e.g. an
        // owner-draw button's hover WM_TIMER) is pumped — otherwise a pre-translate
        // (WalkPreTranslateTree → FromHandlePermanent) derefs a not-yet-detached, freed CWnd
        // and crashes. Mark the subtree pending-destroy + invisible + kill its
        // timers up-front (so IsWindow=false, input/paint skip them, no new WM_TIMER posts),
        // then deliver the destroy + owner-activation chain via beginSyncDestroyDelivery,
        // which finalizes each window (removes it from the maps, purging its queued messages)
        // right after that window's WM_NCDESTROY.
        // Mark the subtree invisible BEFORE erasing its overlay pixels. eraseDialogOverlay
        // synchronously repaints the PARENT dialog (invokeOverlayRepairRepaint) to patch the
        // hole its erase just cut — if this window were still `visible=true` at that moment,
        // the parent's recursive repaint (paintWindowSubtreeToOverlay walks all children,
        // visible or not filtered by each child's own flag) would walk right back into this
        // window and repaint it, resurrecting the ghost in the same synchronous call chain.
        // getWindowVisualBounds (what the erase rect is computed from) never reads .visible,
        // so marking invisible first doesn't affect what gets erased — only what gets excluded
        // from the immediately-following parent repair repaint.
        const markSubtree = (h: number): void => {
            const wi = windows.get(h);
            if (!wi || wi.pendingDestroy) return;
            wi.pendingDestroy = true;
            wi.visible = false;
            killWindowTimers(h);
            for (const childHwnd of [...wi.children]) markSubtree(childHwnd);
        };
        markSubtree(hWnd);

        // The active window going with nothing to take over is deactivated first, while it
        // still exists — the app hears WM_ACTIVATEAPP(FALSE) before WM_DESTROY (Wine
        // send_destroy_message → activate_other_window; see deactivateWithoutSuccessor).
        const deactivation = deactivateWithoutSuccessor(hWnd);

        // Erase the dialog's pixels from the GDI overlay BEFORE teardown, while its
        // rect is still known — otherwise a closed dialog lingers as a ghost over the
        // game (the overlay is a persistent screen-space canvas). Only #32770 dialogs
        // paint into the overlay; skip for other windows (no-op rect).
        if (windowInfo.nativeClassName === '#32770') {
            eraseDialogOverlay(hWnd);
            resetControlInteractionState();
        } else if (isOverlayForm(hWnd)) {
            eraseDialogOverlay(hWnd);
        }

        const ownerHwnd = windowInfo.parent ?? 0;
        const stackCleanup = 4;
        const sync = beginSyncDestroyDelivery(
            ctx, mem, hWnd, finalizeDestroy, stackCleanup,
            () => reactivateOwnerIfNeeded(hWnd, ownerHwnd),
            deactivation,
        );
        if (sync) {
            return sync;
        }

        // Nothing was delivered to the guest — beginSyncDestroyDelivery already finalized the
        // subtree and ran the owner reactivation. Done.
        return 1; // TRUE
    };

    // Deferred-destroy finalizer: actually remove a window from the maps. Called from
    // DispatchMessageW once WM_NCDESTROY has been delivered to the window's wndProc (so
    // MFC's OnNcDestroy has detached the CWnd). Idempotent. See DestroyWindow above.
    const finalizeDestroy = (hWnd: number): void => {
        const wi = windows.get(hWnd);
        if (!wi) return;
        if (wi.parent) {
            const parent = windows.get(wi.parent);
            if (parent) {
                const idx = parent.children.indexOf(hWnd);
                if (idx >= 0) parent.children.splice(idx, 1);
            }
        }
        windows.delete(hWnd);
        removeWindowPlacement(hWnd);
        removeWindowUpdate(hWnd);
        System.getInstance().windowManager.destroyWindow(hWnd);
        refreshHostView();
        Logger.verbose(LogCategory.USER32, `finalizeDestroy: removed window 0x${hWnd.toString(16)}`);
    };
    registerWindowDestroyFinalizer(finalizeDestroy);

    const defWindowProc = (
        ctx: X86Context, mem: Uint8Array, args: number[], textWidth?: 'ansi' | 'wide',
    ): number | ThunkResult => {
        const hWnd = args[0];
        const Msg = args[1];
        const wParam = args[2];
        const lParam = args[3];

        Logger.verbose(LogCategory.USER32, `DefWindowProc${textWidth === 'wide' ? 'W' : 'A'}(0x${hWnd.toString(16)}, ${Msg}, 0x${wParam.toString(16)}, 0x${lParam.toString(16)})`);

        const WM_SETTEXT_DEF = 0x000C;
        const WM_GETTEXT_DEF = 0x000D;
        const WM_GETTEXTLENGTH_DEF = 0x000E;
        const WM_CLOSE = 0x0010;
        const WM_DESTROY = 0x0002;
        const WM_SETCURSOR = 0x0020;
        const WM_NCHITTEST = 0x0084;
        const WM_NCACTIVATE_MSG = 0x0086;
        const WM_WINDOWPOSCHANGED = 0x0047;

        const win = windows.get(hWnd);
        if (Msg === WM_NCHITTEST) {
            return defWindowProcNcHitTest(win, lParam);
        }
        if (win && Msg === WM_WINDOWPOSCHANGED && lParam) {
            const flags = Mem.readUint32(lParam + 24) ?? 0;
            const sendMove = (flags & 0x1000 /* SWP_NOCLIENTMOVE */) === 0;
            const sendSize = (flags & 0x0800 /* SWP_NOCLIENTSIZE */) === 0
                || (flags & 0x8000 /* SWP_STATECHANGED */) !== 0;
            if (!sendMove && !sendSize) return 0;
            let frameId = 0;
            let directThunkReturn: { returnAddr: number; postEsp: number } | undefined;
            const completeSize = (): number | null => 0;
            const sendSizeMessage = (): number | null => {
                if (!sendSize) return 0;
                const sizeType = (win.style & 0x20000000) !== 0 ? 1
                    : ((win.style & 0x01000000) !== 0 ? 2 : 0);
                const sync = trySuspendForSyncWindowMessage(
                    ctx, hWnd, WM_SIZE_GEO, sizeType,
                    makeGeometryLParam(win.width, win.height),
                    'DefWindowProc:WM_WINDOWPOSCHANGED', 16, completeSize, frameId || undefined,
                    directThunkReturn,
                );
                return sync.suspended ? null : 0;
            };
            const sync = trySuspendForSyncWindowMessage(
                ctx, hWnd,
                sendMove ? WM_MOVE_GEO : WM_SIZE_GEO,
                sendMove ? 0 : ((win.style & 0x20000000) !== 0 ? 1 : ((win.style & 0x01000000) !== 0 ? 2 : 0)),
                sendMove
                    ? makeGeometryLParam(win.x, win.y)
                    : makeGeometryLParam(win.width, win.height),
                'DefWindowProc:WM_WINDOWPOSCHANGED', 16,
                sendMove ? sendSizeMessage : completeSize,
            );
            if (sync.suspended) {
                frameId = sync.frameId;
                directThunkReturn = sync.directThunkReturn;
                return {
                    value: 0,
                    suspendedForCallback: true,
                    callbackId: sync.callbackId,
                    stackCleanup: 16,
                    skipStackCheck: true,
                    preserveCallbackReturnAddress: sync.reusedFrame,
                };
            }
            return 0;
        }

        // Ahead of the control branch below: no control class procedure implements
        // WM_SETCURSOR, they all reach it here — a subclassed BUTTON forwarding the
        // message must get the parent offer and the class cursor, not the click path.
        if (Msg === WM_SETCURSOR) {
            const plan = defWindowProcSetCursor(hWnd, wParam, lParam);
            if (typeof plan === 'number') return plan;
            // A parent that answers by sending WM_SETCURSOR back down would otherwise
            // recurse until the callback pool is gone (same hazard as DefDlgProc's
            // dlgProcInFlight). Re-entering for this window means the offer was made.
            if (setCursorForwardInFlight.has(hWnd)) return plan.onParentResult(0);
            setCursorForwardInFlight.add(hWnd);
            const sync = trySuspendForSyncWindowMessage(
                ctx, plan.forwardTo, WM_SETCURSOR, wParam, lParam,
                'DefWindowProc:WM_SETCURSOR', 16,
                (parentResult: number) => {
                    setCursorForwardInFlight.delete(hWnd);
                    return plan.onParentResult(parentResult >>> 0) >>> 0;
                },
            );
            if (!sync.suspended) {
                setCursorForwardInFlight.delete(hWnd);
                return plan.onParentResult(0);
            }
            return {
                value: 0,
                suspendedForCallback: true,
                callbackId: sync.callbackId,
                stackCleanup: 16,
                skipStackCheck: true,
                preserveCallbackReturnAddress: sync.reusedFrame,
            };
        }

        if (win?.isSystemControl) {
            // A system control's wndProc IS this thunk (createDialogChildren), so a guest
            // that subclasses the control and forwards what it doesn't handle lands here —
            // which on real Windows is the BUTTON/LISTBOX/COMBOBOX class proc. Run the
            // class's input behavior (click -> WM_COMMAND(BN_CLICKED), combo drop, …)
            // before the message-based handling, or the forwarded click dies here.
            const WM_KEYDOWN_CTL = 0x0100, WM_KEYUP_CTL = 0x0101;
            const classHandled = (Msg === WM_KEYDOWN_CTL || Msg === WM_KEYUP_CTL)
                ? handleSystemControlKey(win, Msg, wParam & 0xFF)
                : handleSystemControlClassMouse(win, Msg, wParam, lParam);
            if (classHandled) {
                const notification = takePendingControlNotification();
                if (notification) {
                    const sync = trySuspendForSyncWindowMessage(
                        ctx, notification.hwnd, notification.msg,
                        notification.wParam, notification.lParam,
                        'DefWindowProc:control-notify', 16, () => 0,
                    );
                    if (sync.suspended) {
                        return {
                            value: 0,
                            suspendedForCallback: true,
                            callbackId: sync.callbackId,
                            stackCleanup: 16,
                            skipStackCheck: true,
                            preserveCallbackReturnAddress: sync.reusedFrame,
                        };
                    }
                }
                return 0;
            }
            const result = handleSystemControlMessage(win, Msg, wParam, lParam, mem, textWidth);
            if (isContentChangingMessage(win, Msg)) {
                // A CAPTION alone needs the old pixels dropped: on a guest-painted parent
                // a repaint can only STAMP the control, so the new text would land on top
                // of the previous one and both stay readable. The other content messages
                // restamp in place, and erasing for those widens the damage a control's
                // own repaint is allowed to touch.
                if (Msg === WM_SETTEXT_DEF) eraseControlOverlayRect(win);
                repaintDialogAfterContentChange(win.parent ?? hWnd);
            }
            return result;
        }

        // The class procedure is what stores a window's text on Win32 — Set/GetWindowText
        // only send these — so a guest procedure that forwards what it does not handle has
        // to find the caption here. Without it a subclasser's forwarded WM_SETTEXT is
        // dropped and WM_GETTEXT answers an empty string.
        if (win && (Msg === WM_SETTEXT_DEF || Msg === WM_GETTEXT_DEF || Msg === WM_GETTEXTLENGTH_DEF)) {
            return defaultWindowText(win, Msg, wParam, lParam, mem, false);
        }

        if (Msg === WM_PAINT_GEO) {
            const paint = runDefaultWindowPaint(ctx, mem, hWnd, 'DefWindowProc', 16);
            return paint ?? 0;
        }

        if (Msg === WM_ERASEBKGND_PAINT) {
            // The class brush is the ONLY thing that paints a plain registered class's
            // client: a window whose whole UI is child controls shows whatever was on the
            // screen between them (here, the DirectDraw primary) until this fills it.
            return eraseWindowBackground(hWnd, wParam >>> 0);
        }

        if (Msg === WM_CLOSE) {
            // Default: DestroyWindow(hWnd) which posts WM_DESTROY
            Logger.log(LogCategory.USER32, `DefWindowProcA: WM_CLOSE -> DestroyWindow(0x${hWnd.toString(16)})`);
            exports['DestroyWindow']?.(ctx, mem, [hWnd]);
            return 0;
        }

        if (Msg === WM_DESTROY) {
            // DefWindowProc does NOT call PostQuitMessage — that's the app's responsibility.
            // Only return 0 to indicate "processed".
            return 0;
        }

        if (Msg === WM_NCACTIVATE_MSG) {
            // Repaint the caption in the active/inactive colours and answer TRUE
            // (Wine defwnd.c:2452). FALSE would mean "refuse the activation change".
            return 1;
        }

        return 0; // 0 = processed
    };

    exports['DefWindowProcA'] = (ctx, mem, args) => defWindowProc(ctx, mem, args);

    // DefWindowProc never awaits, so the dialog manager can call it inline.
    defWindowProcImpl = exports['DefWindowProcA'] as SyncWndProcImpl;

    // The A and W procedures differ only in the charset of the text messages — a Unicode
    // app that forwards WM_GETTEXT expects wide characters in its buffer, and answering
    // ANSI there is a silent corruption rather than a visible failure.
    exports['DefWindowProcW'] = (ctx, mem, args) => {
        const win = windows.get(args[0]);
        const Msg = args[1];
        if (win && !win.isSystemControl
            && (Msg === 0x000C || Msg === 0x000D || Msg === 0x000E)) {
            return defaultWindowText(win, Msg, args[2], args[3], mem, true);
        }
        return defWindowProc(ctx, mem, args, 'wide');
    };
    exports['DefMDIChildProcA'] = exports['DefWindowProcA'];
    exports['DefMDIChildProcW'] = exports['DefWindowProcA'];
    exports['DefFrameProcA'] = (ctx, mem, args) =>
        exports['DefWindowProcA'](ctx, mem, [args[0], args[2], args[3], args[4]]);
    exports['DefFrameProcW'] = exports['DefFrameProcA'];

    const showWindowImpl = (
        ctx: any,
        hWnd: number,
        nCmdShow: number,
        stackCleanup: number,
        forcedResult?: number,
        existingFrameId = 0,
    ): any => {

        Logger.verbose(LogCategory.USER32, `ShowWindow(0x${hWnd.toString(16)}, ${nCmdShow})`);

        const window = windows.get(hWnd);
        if (!window || nCmdShow < 0 || nCmdShow > 11) return 0;

        const WS_VISIBLE = 0x10000000;
        const WS_CHILD = 0x40000000;
        const WS_POPUP = 0x80000000;
        const WS_CAPTION = 0x00c00000;
        const WS_MINIMIZE = 0x20000000;
        const WS_MAXIMIZE = 0x01000000;

        // The launcher's wShowWindow is spent by the first ShowWindow of a top-level
        // window — Wine's show_window uses the same test: no WS_CHILD, no owner, and a
        // popup only when it also carries a caption. It is spent whatever command that
        // call uses, because the whole point is that the launcher decided how the first
        // window appears. Only the three "whatever the launcher said" commands take the
        // value; an explicit SW_HIDE or SW_SHOWMAXIMIZED still wins, and later calls are
        // ordinary shows, which is why an application can still hide its own window.
        const spendsStartupShow = (window.style & WS_CHILD) === 0
            && (window.parent ?? 0) === 0
            && ((window.style & WS_POPUP) === 0
                || (window.style & (WS_POPUP | WS_CAPTION)) === (WS_POPUP | WS_CAPTION));
        if (spendsStartupShow) {
            const fromStartup = takeStartupShowWindow();
            if (fromStartup !== null && fromStartup >= 0 && fromStartup <= 11
                && (nCmdShow === 1 /* SW_SHOWNORMAL */ || nCmdShow === 5 /* SW_SHOW */
                    || nCmdShow === 10 /* SW_SHOWDEFAULT */)) {
                nCmdShow = fromStartup;
            }
        }

        const wasVisible = (window.style & WS_VISIBLE) !== 0;
        const resultValue = forcedResult ?? (wasVisible ? 1 : 0);
        const show = nCmdShow !== 0;
        const visibilityChanged = show !== wasVisible;
        const isChild = (window.style & WS_CHILD) !== 0;
        const noActivate = isChild || nCmdShow === 4 || nCmdShow === 6
            || nCmdShow === 7 || nCmdShow === 8 || nCmdShow === 11;
        const noZOrder = isChild || nCmdShow === 4 || nCmdShow === 6 || nCmdShow === 7
            || (!show && System.getInstance().windowManager.getActiveHwnd() !== hWnd);

        if ((nCmdShow === 0 && !wasVisible) || (nCmdShow === 5 && wasVisible)) {
            return resultValue;
        }

        let skipZOrder = noZOrder;
        let insertAfter = 0;
        let activationPlan: SyncActivationPlan | undefined;
        const applyShowState = (): number => {
            const live = windows.get(hWnd);
            if (live !== window || live.pendingDestroy) return resultValue;

            if (nCmdShow === 2 || nCmdShow === 6 || nCmdShow === 7 || nCmdShow === 11) {
                live.style = (live.style | WS_MINIMIZE) & ~WS_MAXIMIZE;
            } else if (nCmdShow === 3) {
                live.style = (live.style | WS_MAXIMIZE) & ~WS_MINIMIZE;
            } else if (nCmdShow === 1 || nCmdShow === 4 || nCmdShow === 9 || nCmdShow === 10) {
                live.style &= ~(WS_MINIMIZE | WS_MAXIMIZE);
            }

            if (visibilityChanged) {
                live.visible = show;
                if (show && !live.parent) System.getInstance().notifyWindowTitle(live.title, 'ShowWindow', true);
                if (show) live.style |= WS_VISIBLE;
                else live.style &= ~WS_VISIBLE;

                const wm = System.getInstance().windowManager;
                const wmWin = wm.getWindow(hWnd);
                if (wmWin) wmWin.visible = show;

                if (!show) {
                    if (live.dialogInitInProgress === 'activate') live.dialogInitInProgress = 'modeless';
                    eraseHiddenWindowPixels(live);
                    if (!isChild && wm.getActiveHwnd() === hWnd) {
                        const successor = wm.getZOrder().find(candidate => {
                            if (candidate === hWnd) return false;
                            const next = wm.getWindow(candidate);
                            // A disabled top-level window cannot become active. This matters
                            // for nested modal dialogs: MFC disables the main window while the
                            // intermediate dialog remains enabled, so choosing the disabled
                            // owner here would route the next click through the window beneath
                            // the still-visible modal dialog.
                            return !!next?.visible
                                && (next.style & WS_CHILD) === 0
                                && (next.style & 0x08000000 /* WS_DISABLED */) === 0;
                        }) ?? 0;
                        if (successor) activationPlan = planSyncActivation(successor);
                        else {
                            const owner = wm.getWindowOwnerThread(hWnd);
                            const sync = !owner || owner === System.getInstance().scheduler.getCurrentThreadId();
                            const steps = deactivateWithoutSuccessor(hWnd, sync);
                            if (sync) activationPlan = { previous: hWnd, target: 0, steps };
                            else for (const s of steps) wm.postMessage(s.hwnd, s.msg, s.wParam, s.lParam);
                        }
                    }
                } else if (isEffectivelyVisible(live)) {
                    if (!skipZOrder && !isChild) wm.setWindowZOrder(hWnd, insertAfter | 0);
                    noteDialogOverlayCandidate(live);
                    invalidateWindow(hWnd, null, true);
                    if (live.isSystemControl && live.parent) {
                        repaintDialogAfterContentChange(live.parent);
                    }
                    // Showing invalidates the window; WM_PAINT is still dispatched even
                    // when our flat-overlay fallback supplied an immediate default face.
                    // The guest may handle it (and owner-draw its controls), replacing the
                    // fallback exactly as the native paint lifecycle would.
                    if (!live.createInProgress) {
                        if (live.guestCustomPaint) requestGuestDialogPaint(hWnd);
                        else System.getInstance().windowManager.postMessage(hWnd, WM_PAINT, 0, 0);
                    }
                }
            }

            if (show && !noActivate && !isChild) {
                const wm = System.getInstance().windowManager;
                if (wm.getActiveHwnd() !== hWnd || needsActivationDelivery(hWnd)) {
                    activationPlan = planSyncActivation(hWnd);
                }
            }

            if (!isChild) refreshHostView();
            if (isAnimateControlWindow(live)) onAnimateShowWindow(hWnd, nCmdShow);
            return resultValue;
        };

        let chainFrameId = existingFrameId;
        let chainDirect: { returnAddr: number; postEsp: number } | undefined;
        let pendingSizeMoveSuspension: { callbackId: number; reusedFrame: boolean } | null = null;
        const minMaxBefore = window.style & (WS_MINIMIZE | WS_MAXIMIZE);
        const process = System.getInstance().process;
        let windowPosPtr = 0;
        let positionGeometryChanged = false;
        const finishPosition = (): number | null => {
            if (windowPosPtr && process) {
                const ptr = windowPosPtr;
                windowPosPtr = 0;
                process.memory.free(ptr);
            }
            return sendPendingSizeMove();
        };
        const sendPositionMessage = (message: number, complete: () => number | null): number | null => {
            if (windows.get(hWnd) !== window || window.pendingDestroy
                || (message === 0x0047 && window.visible !== show)) return finishPosition();
            const sync = trySuspendForSyncWindowMessage(
                ctx, hWnd, message, 0, windowPosPtr, 'ShowWindow', stackCleanup,
                complete, chainFrameId || undefined, chainDirect,
            );
            if (!sync.suspended) return complete();
            pendingSizeMoveSuspension = sync;
            chainFrameId = sync.frameId || chainFrameId;
            chainDirect = sync.directThunkReturn;
            return null;
        };
        const sendPendingSizeMove = (): number | null => {
            const live = windows.get(hWnd);
            if (live !== window || live.pendingDestroy || !show || !live.sizeMovePending) return resultValue;
            if (!visibilityChanged && (live.style & (WS_MINIMIZE | WS_MAXIMIZE)) === minMaxBefore) return resultValue;
            live.sizeMovePending = false;
            if (positionGeometryChanged) return resultValue;
            const sizeType = (live.style & WS_MAXIMIZE) !== 0 ? 2 : ((live.style & WS_MINIMIZE) !== 0 ? 1 : 0);
            const sizeLParam = sizeType === 1 ? 0 : makeGeometryLParam(live.width, live.height);
            const sendMove = (): number | null => {
                const move = trySuspendForSyncWindowMessage(
                    ctx, hWnd, WM_MOVE_GEO, 0, makeGeometryLParam(live.x, live.y),
                    'ShowWindow', stackCleanup, () => resultValue, chainFrameId || undefined, chainDirect,
                );
                return move.suspended ? null : resultValue;
            };
            const size = trySuspendForSyncWindowMessage(
                ctx, hWnd, WM_SIZE_GEO, sizeType, sizeLParam,
                'ShowWindow', stackCleanup, sendMove, chainFrameId || undefined, chainDirect,
            );
            if (!size.suspended) return resultValue;
            pendingSizeMoveSuspension = size;
            if (!chainFrameId && !chainDirect) {
                chainFrameId = size.frameId;
                chainDirect = size.directThunkReturn;
            }
            return null;
        };
        const showThenSizeMove = (): number | null => {
            if (windows.get(hWnd) !== window || window.pendingDestroy) return finishPosition();
            if (windowPosPtr) {
                const flags = Mem.readUint32(windowPosPtr + 24) ?? 3;
                insertAfter = Mem.readUint32(windowPosPtr + 4) ?? 0;
                skipZOrder = (flags & 0x0004) !== 0 || !isWindowPosZOrderRequestValid(window, insertAfter, flags);
                const pos = clientRectFromWindowPos(window,
                    Mem.readInt32(windowPosPtr + 8) ?? window.x,
                    Mem.readInt32(windowPosPtr + 12) ?? window.y,
                    Mem.readInt32(windowPosPtr + 16) ?? window.width,
                    Mem.readInt32(windowPosPtr + 20) ?? window.height);
                const geometry = applyWindowPosGeometry(hWnd, pos.x, pos.y, pos.width, pos.height, flags);
                positionGeometryChanged = !!(geometry?.moved || geometry?.resized);
                const finalFlags = (flags & ~(0x40 | 0x80 | 0x800 | 0x1000))
                    | (show ? 0x40 : 0x80)
                    | (geometry?.moved ? 0 : 0x1000) | (geometry?.resized ? 0 : 0x800);
                Mem.writeUint32(windowPosPtr + 24, finalFlags);
            }
            applyShowState();
            const frame = { id: chainFrameId, direct: chainDirect };
            const activation = createSyncActivationDelivery(ctx, activationPlan, 'ShowWindow', stackCleanup, frame);
            const result = activation.run(() => {
                chainFrameId = frame.id;
                chainDirect = frame.direct;
                return windowPosPtr ? sendPositionMessage(0x0047, finishPosition)
                    : sendPendingSizeMove();
            });
            if (activation.suspension?.suspended) pendingSizeMoveSuspension = activation.suspension;
            return result;
        };
        const beginPositionChange = (): number | null => {
            if (windows.get(hWnd) !== window || window.pendingDestroy) return resultValue;
            const wndProc = resolveGuestWndProc(window);
            if (visibilityChanged && wndProc && !isSentinelWndProc(wndProc)
                && (!window.isSystemControl || window.wndProcSubclassed) && process?.memory?.alloc) {
                windowPosPtr = process.memory.alloc(28, 'HEAP', 'rw');
                if (windowPosPtr) {
                    const rect = windowRectFromClientRect(window, window.x, window.y);
                    const flags = 3 | (show ? 0x40 : 0x80)
                        | (noActivate ? 0x10 : 0) | (noZOrder ? 4 : 0);
                    [hWnd, 0, rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top, flags]
                        .forEach((value, i) => Mem.writeUint32(windowPosPtr + i * 4, value >>> 0));
                    return sendPositionMessage(0x0046, showThenSizeMove);
                }
            }
            return showThenSizeMove();
        };

        // USER sends WM_SHOWWINDOW synchronously before SetWindowPos changes WS_VISIBLE.
        if (visibilityChanged || nCmdShow === 8 /* SW_SHOWNA */) {
            const sync = trySuspendForSyncWindowMessage(
                ctx, hWnd, 0x0018 /* WM_SHOWWINDOW */, show ? 1 : 0, 0,
                'ShowWindow', stackCleanup, beginPositionChange, existingFrameId || undefined,
            );
            if (sync.suspended) {
                chainFrameId = sync.frameId || existingFrameId;
                chainDirect = sync.directThunkReturn;
                return {
                    value: resultValue,
                    suspendedForCallback: true,
                    callbackId: sync.callbackId,
                    stackCleanup,
                    skipStackCheck: true,
                    preserveCallbackReturnAddress: sync.reusedFrame,
                };
            }
        }
        if (beginPositionChange() === null && pendingSizeMoveSuspension) {
            const s: { callbackId: number; reusedFrame: boolean } = pendingSizeMoveSuspension;
            return {
                value: resultValue,
                suspendedForCallback: true,
                callbackId: s.callbackId,
                stackCleanup,
                skipStackCheck: true,
                preserveCallbackReturnAddress: s.reusedFrame,
            };
        }
        return resultValue;
    };

    exports['ShowWindow'] = (ctx, mem, args) =>
        showWindowImpl(ctx, args[0] >>> 0, args[1] | 0, 8);

    exports['UpdateWindow'] = (ctx, mem, args) => {
        const hWnd = args[0];
        Logger.verbose(LogCategory.USER32, `UpdateWindow(0x${hWnd.toString(16)})`);

        if (!hWnd || !hasPendingUpdate(hWnd)) return 1;

        if (isWindowUpdateLocked(hWnd)) return 1;

        const win = windows.get(hWnd);
        if (win && !isEffectivelyVisible(win)) return 1;
        if (win && isDialogLikeWindow(win)) {
            repaintDialogOverlayIfVisible(hWnd);
            return 1;
        }

        System.getInstance().windowManager.postMessage(hWnd, WM_PAINT, 0, 0);
        // Plain window hosting system controls: the guest may not paint at all —
        // recomposite the controls regardless.
        if (win && hasSystemControlChildren(win)) {
            repaintDialogAfterContentChange(hWnd);
        }
        System.getInstance().scheduler.wakeMessageWaiters();
        return 1; // TRUE
    };

    const setWindowPosImpl = (
        ctx: any,
        mem: Uint8Array,
        args: number[],
        stackCleanup: number,
        existingFrameId = 0,
        onComplete?: () => number | null,
        onFrame?: (frameId: number) => void,
    ): any => {
        const hWnd = args[0] >>> 0;
        const hWndInsertAfter = args[1] >>> 0;
        const x = Math.max(-32768, Math.min(32767, args[2] | 0));
        const y = Math.max(-32768, Math.min(32767, args[3] | 0));
        const cx = Math.max(0, Math.min(32767, args[4] | 0));
        const cy = Math.max(0, Math.min(32767, args[5] | 0));
        const uFlags = args[6] >>> 0;

        Logger.verbose(LogCategory.USER32,
            `SetWindowPos(0x${hWnd.toString(16)}, insertAfter=0x${hWndInsertAfter.toString(16)}, x=${x}, y=${y}, cx=${cx}, cy=${cy}, flags=0x${uFlags.toString(16)})`);

        const window = windows.get(hWnd);
        if (!window) return 0;
        // An invalid child Z-order target suppresses only the Z-order portion. USER
        // still applies move/size/show flags (native launchers commonly pass
        // HWND_TOPMOST while positioning a child page).

        const SWP_NOSIZE = 0x0001;
        const SWP_NOMOVE = 0x0002;
        const SWP_NOZORDER = 0x0004;
        const SWP_NOREDRAW = 0x0008;
        const SWP_NOACTIVATE = 0x0010;
        const SWP_FRAMECHANGED = 0x0020;
        const SWP_SHOWWINDOW = 0x0040;
        const SWP_HIDEWINDOW = 0x0080;
        const SWP_NOSENDCHANGING = 0x0400;
        const SWP_NOCLIENTSIZE = 0x0800;
        const SWP_NOCLIENTMOVE = 0x1000;
        const WS_VISIBLE = 0x10000000;
        const WS_CHILD = 0x40000000;
        const process = System.getInstance().process;

        type WindowPosValue = {
            insertAfter: number; x: number; y: number; cx: number; cy: number; flags: number;
        };

        const writeWindowPos = (ptr: number, pos: WindowPosValue): void => {
            Mem.writeUint32(ptr, hWnd);
            Mem.writeUint32(ptr + 4, pos.insertAfter);
            Mem.writeUint32(ptr + 8, pos.x >>> 0);
            Mem.writeUint32(ptr + 12, pos.y >>> 0);
            Mem.writeUint32(ptr + 16, pos.cx >>> 0);
            Mem.writeUint32(ptr + 20, pos.cy >>> 0);
            Mem.writeUint32(ptr + 24, pos.flags >>> 0);
        };
        const readWindowPos = (ptr: number): WindowPosValue => ({
            insertAfter: Mem.readUint32(ptr + 4) ?? hWndInsertAfter,
            x: Math.max(-32768, Math.min(32767, Mem.readInt32(ptr + 8) ?? x)),
            y: Math.max(-32768, Math.min(32767, Mem.readInt32(ptr + 12) ?? y)),
            cx: Math.max(0, Math.min(32767, Mem.readInt32(ptr + 16) ?? cx)),
            cy: Math.max(0, Math.min(32767, Mem.readInt32(ptr + 20) ?? cy)),
            flags: Mem.readUint32(ptr + 24) ?? uFlags,
        });

        let activationPlan: SyncActivationPlan | undefined;
        const applyWindowPos = (pos: WindowPosValue, ptr: number): boolean => {
            const live = windows.get(hWnd);
            if (!live) return false;

            let flags = pos.flags >>> 0;
            if (!isWindowPosZOrderRequestValid(live, pos.insertAfter, flags)) {
                // HWND_TOPMOST/NOTOPMOST belong to the desktop Z-order domain. Some
                // legacy callers nevertheless use that pair for a WS_CHILD page while
                // supplying desktop coordinates. Downgrade the invalid Z request to
                // ordinary child Z-order and map the accompanying point into the
                // parent's client space. This is style/coordinate-domain compatibility,
                // independent of dialog class, resource ids, or application identity.
                if ((live.style & WS_CHILD) && !(flags & SWP_NOMOVE)
                    && (pos.insertAfter === 0xffffffff || pos.insertAfter === 0xfffffffe)
                    && live.parent) {
                    const parent = windows.get(live.parent);
                    if (parent) {
                        const origin = getAbsoluteWindowPosition(parent);
                        pos.x -= origin.x;
                        pos.y -= origin.y;
                    }
                }
                flags |= SWP_NOZORDER;
            }
            const wasVisible = (live.style & WS_VISIBLE) !== 0;
            if (wasVisible) flags &= ~SWP_SHOWWINDOW;
            else {
                flags &= ~SWP_HIDEWINDOW;
                if (!(flags & SWP_SHOWWINDOW)) flags |= SWP_NOREDRAW;
            }
            const client = clientRectFromWindowPos(live, pos.x, pos.y, pos.cx, pos.cy);
            if (!(flags & SWP_NOSIZE) && client.width === live.width && client.height === live.height) flags |= SWP_NOSIZE;
            if (!(flags & SWP_NOMOVE) && client.x === live.x && client.y === live.y) flags |= SWP_NOMOVE;

            const oldRect = { x: live.x, y: live.y, w: live.width, h: live.height };
            const showing = (flags & SWP_SHOWWINDOW) !== 0;
            const hiding = !showing && (flags & SWP_HIDEWINDOW) !== 0;

            if (hiding) eraseHiddenWindowPixels(live);

            if (!(flags & SWP_NOZORDER)) {
                if (live.style & WS_CHILD) reorderChildInParent(hWnd, pos.insertAfter | 0);
                else System.getInstance().windowManager.setWindowZOrder(hWnd, pos.insertAfter | 0);
            }

            const geom = applyWindowPosGeometry(
                hWnd, client.x, client.y, client.width, client.height, flags,
                { skipDialogOverlayRepaint: true },
            );
            const moved = !!geom?.moved;
            const resized = !!geom?.resized;
            if (showing) {
                live.visible = true;
                live.style |= WS_VISIBLE;
                if (!live.parent) System.getInstance().notifyWindowTitle(live.title, 'SetWindowPos', true);
            } else if (hiding) {
                live.visible = false;
                live.style &= ~WS_VISIBLE;
                if (live.dialogInitInProgress === 'activate') live.dialogInitInProgress = 'modeless';
            }
            if (!moved) flags |= SWP_NOCLIENTMOVE;
            if (!resized) flags |= SWP_NOCLIENTSIZE;
            pos.flags = flags;
            if (ptr) writeWindowPos(ptr, pos);

            const wmWin = System.getInstance().windowManager.getWindow(hWnd);
            if (wmWin) wmWin.visible = live.visible;
            if (!(live.style & WS_CHILD) && (moved || resized || showing || hiding)) refreshHostView();

            if (!(flags & SWP_NOREDRAW) && live.parent && wasVisible
                && (hiding || moved || resized || !(flags & SWP_NOZORDER))) {
                invalidateWindow(live.parent, {
                    left: oldRect.x,
                    top: oldRect.y,
                    right: oldRect.x + oldRect.w,
                    bottom: oldRect.y + oldRect.h,
                }, true);
            }
            if (!(flags & SWP_NOREDRAW) && live.visible
                && (showing || moved || resized || (flags & SWP_FRAMECHANGED))) {
                invalidateWindow(hWnd, null, true);
                noteDialogOverlayCandidate(live);
            }
            if (!(flags & SWP_NOACTIVATE) && !(live.style & WS_CHILD) && !hiding) {
                activationPlan = planSyncActivation(hWnd);
            }
            Logger.verbose(LogCategory.USER32,
                `SetWindowPos result: win.x=${live.x} win.y=${live.y} win.w=${live.width} win.h=${live.height} flags=0x${flags.toString(16)}`);
            return moved || resized || showing || hiding || !(flags & SWP_NOZORDER) || !!(flags & SWP_FRAMECHANGED);
        };

        const wndProc = resolveGuestWndProc(window);
        const hasGuestWndProc = !!wndProc && !isSentinelWndProc(wndProc)
            && (!window.isSystemControl || !!window.wndProcSubclassed);
        if (!hasGuestWndProc || !process) {
            const pos = { insertAfter: hWndInsertAfter, x, y, cx, cy, flags: uFlags };
            const changed = applyWindowPos(pos, 0);
            // Built-in/sentinel windows have no guest callback stack to suspend.
            if (activationPlan) activateTopLevelWindow(activationPlan.target);
            if (changed) finishWindowPosRepaint(hWnd);
            return onComplete ? onComplete() : 1;
        }

        const callbackManager = process.dispatcher?.callbackManager;
        if (!callbackManager) return 0;
        const windowPosPtr = process.memory.alloc(28, 'HEAP', 'rw');
        if (!windowPosPtr) return 0;
        writeWindowPos(windowPosPtr, { insertAfter: hWndInsertAfter, x, y, cx, cy, flags: uFlags });
        const frame = { id: existingFrameId, direct: undefined as { returnAddr: number; postEsp: number } | undefined };
        let suspension: ReturnType<typeof trySuspendForSyncWindowMessage> | undefined;
        let freed = false;
        const finish = (): number | null => {
            if (!freed) { process.memory.free(windowPosPtr); freed = true; }
            if (windows.get(hWnd) === window) finishWindowPosRepaint(hWnd);
            return onComplete ? onComplete() : 1;
        };
        const send = (message: number, complete: () => number | null): number | null => {
            if (windows.get(hWnd) !== window || window.pendingDestroy) return finish();
            const call = trySuspendForSyncWindowMessage(ctx, hWnd, message, 0, windowPosPtr,
                'SetWindowPos', stackCleanup, complete, frame.id || undefined, frame.direct);
            if (!call.suspended) return complete();
            suspension = call;
            frame.id = call.frameId;
            frame.direct = call.directThunkReturn;
            if (frame.id) onFrame?.(frame.id);
            return null;
        };
        const afterChanging = (): number | null => {
            if (windows.get(hWnd) !== window || window.pendingDestroy) return finish();
            const changed = applyWindowPos(readWindowPos(windowPosPtr), windowPosPtr);
            const activation = createSyncActivationDelivery(ctx, activationPlan, 'SetWindowPos', stackCleanup, frame);
            const result = activation.run(() => changed ? send(0x0047 /* WM_WINDOWPOSCHANGED */, finish) : finish());
            if (activation.suspension?.suspended) suspension = activation.suspension;
            return result;
        };
        const result = uFlags & SWP_NOSENDCHANGING
            ? afterChanging() : send(0x0046 /* WM_WINDOWPOSCHANGING */, afterChanging);
        if (result !== null || !suspension?.suspended) return result ?? finish();
        return {
            value: 1,
            suspendedForCallback: true,
            callbackId: suspension.callbackId,
            stackCleanup,
            skipStackCheck: true,
            preserveCallbackReturnAddress: suspension.reusedFrame,
        };
    };

    exports['SetWindowPos'] = (ctx, mem, args) =>
        setWindowPosImpl(ctx, mem, args, 7 * 4);

    exports['MoveWindow'] = (ctx, mem, args) => {
        const hWnd = args[0] >>> 0;
        const X = args[1] | 0;
        const Y = args[2] | 0;
        const nWidth = args[3] | 0;
        const nHeight = args[4] | 0;
        const bRepaint = args[5] !== 0;

        Logger.verbose(LogCategory.USER32,
            `MoveWindow(0x${hWnd.toString(16)}, x=${X}, y=${Y}, w=${nWidth}, h=${nHeight}, repaint=${bRepaint})`);

        const flags = 0x0004 /* SWP_NOZORDER */ | 0x0010 /* SWP_NOACTIVATE */
            | (bRepaint ? 0 : 0x0008 /* SWP_NOREDRAW */);
        return setWindowPosImpl(ctx, mem, [
            hWnd, 0, X, Y, nWidth, nHeight, flags,
        ], 6 * 4);
    };

    exports['ShowCursor'] = (ctx, mem, args) => {
        const bShow = args[0] !== 0;
        const prevCount = getCursorDisplayCount();
        const wasVisible = isGuestCursorVisible();
        const nextCount = updateCursorDisplayCount(bShow ? 1 : -1);
        // ShowCursor is a COUNTER; visibility is only its sign. Apps drive it in loops
        // (`while (ShowCursor(FALSE) >= 0);` is the idiomatic force-hide), so most calls
        // move the count without changing what the host should show — and the host sync
        // costs a cursor-resource lookup each time. Sync on the transition only.
        if (isGuestCursorVisible() !== wasVisible) syncHostCursorToGuestState();
        Logger.verbose(LogCategory.USER32, `ShowCursor(${bShow ? 1 : 0}) -> ${nextCount} (prev=${prevCount}), visible=${isGuestCursorVisible()}`);
        return nextCount;
    };

    // BOOL OpenIcon(HWND hWnd) — restores a minimized window
    // We never minimize, so just return TRUE (success)
    exports['OpenIcon'] = (ctx, mem, args) => {
        const hWnd = args[0] >>> 0;
        Logger.verbose(LogCategory.USER32, `OpenIcon(0x${hWnd.toString(16)})`);
        if (!windows.has(hWnd)) return 0;
        return showWindowImpl(ctx, hWnd, 9 /* SW_RESTORE */, 4, 1);
    };

    // BOOL CloseWindow(HWND hWnd) — minimizes the specified window (does NOT destroy it)
    // We don't support minimizing in emulator, return TRUE
    exports['CloseWindow'] = (ctx, mem, args) => {
        const hWnd = args[0] >>> 0;
        Logger.verbose(LogCategory.USER32, `CloseWindow(0x${hWnd.toString(16)})`);
        if (!windows.has(hWnd)) return 0;
        return showWindowImpl(ctx, hWnd, 6 /* SW_MINIMIZE */, 4, 1);
    };

    exports['InvalidateRect'] = (ctx, mem, args) => {
        const hWnd = args[0];
        const lpRect = args[1];
        const bErase = args[2];

        Logger.verbose(LogCategory.USER32, `InvalidateRect(0x${hWnd.toString(16)}, ${lpRect ? 'rect' : 'NULL'}, ${bErase})`);

        if (!hWnd) return 1;

        const rect = lpRect ? readClientRectFromMem(mem, lpRect) : null;
        invalidateWindow(hWnd, rect, bErase !== 0);

        if (isWindowUpdateLocked(hWnd)) return 1;

        const win = windows.get(hWnd);
        if (win && !isEffectivelyVisible(win)) return 1;
        if (win?.isSystemControl && win.parent && requestSubclassedControlPaint(win)) {
            invalidateControlColors(hWnd);
        } else if (win?.isSystemControl && win.parent) {
            invalidateControlColors(hWnd); // next EndPaint chain re-queries WM_CTLCOLOR*
            // An owner-draw button's pixels exist only as the parent's WM_DRAWITEM, so the
            // chrome restamp below draws nothing for it — Win32 gets them back by handing
            // the button a WM_PAINT (button.c: WM_PAINT -> OB_Paint -> WM_DRAWITEM). Ask for
            // that paint instead of running it: this is a hot, synchronous API and the
            // WM_DRAWITEM is a guest callback.
            requestOwnerDrawButtonPaint(win);
            repaintDialogAfterContentChange(win.parent);
        } else if (win && isDialogLikeWindow(win)) {
            repaintDialogOverlayIfVisible(hWnd);
        } else if (win) {
            System.getInstance().windowManager.postMessage(hWnd, WM_PAINT, 0, 0);
            if (hasSystemControlChildren(win)) {
                repaintDialogAfterContentChange(hWnd);
            }
        }
        // Win32: InvalidateRect marks invalid; WM_PAINT delivered on pump / UpdateWindow.

        return 1; // TRUE
    };

    exports['GetDC'] = (ctx, mem, args) => {
        const hWnd = args[0];
        const gdi = System.getInstance().gdiContext;
        const hdc = createWindowClientDC(gdi, hWnd);
        Logger.verbose(LogCategory.USER32, `GetDC(0x${hWnd.toString(16)}) -> 0x${hdc.toString(16)}`);
        return hdc;
    };

    exports['GetWindowDC'] = (ctx, mem, args) => {
        const hWnd = args[0];
        const gdi = System.getInstance().gdiContext;
        const hdc = createWindowClientDC(gdi, hWnd);
        Logger.log(LogCategory.USER32, `GetWindowDC(0x${hWnd.toString(16)}) -> 0x${hdc.toString(16)}`);
        return hdc;
    };

    exports['ReleaseDC'] = (ctx, mem, args) => {
        const hWnd = args[0];
        const hDC = args[1];
        Logger.verbose(LogCategory.USER32, `ReleaseDC(0x${hWnd.toString(16)}, 0x${hDC.toString(16)})`);
        const gdi = System.getInstance().gdiContext;

        // LockWindowUpdate: drawing without DCX_LOCKWINDOWUPDATE must not reach the
        // screen (Wine win.c test_LockWindowUpdate — pixels stay at the pre-lock value
        // after unlock). Drop the dirty flag so a later accidental flush cannot publish them.
        if (hWnd && isWindowUpdateLocked(hWnd)) {
            gdi.clearDirty(hDC);
            gdi.releaseDC(hDC);
            return 1;
        }

        publishWindowDC(hWnd, hDC);
        gdi.releaseDC(hDC);
        return 1;
    };

    exports['BeginPaint'] = (ctx, mem, args) => {
        const hWnd = args[0];
        const lpPaint = args[1];

        Logger.verbose(LogCategory.USER32, `BeginPaint(0x${hWnd.toString(16)}, 0x${lpPaint.toString(16)})`);

        const gdi = System.getInstance().gdiContext;
        const window = getWindowByHandle(hWnd);
        const hdc = createWindowClientDC(gdi, hWnd);
        gdi.markPaintDC(hdc);

        // See runDefaultWindowPaint: a paint with no update region is our own artifact and
        // means "repaint everything", which in Win32 always comes with an erase.
        //
        // But that synthesized erase must be ONE-SHOT, the way the real flag is. Win32 cannot
        // recurse here because BeginPaint consumes the erase bit; we re-derive ours from a
        // condition the erase does not change, so a WndProc that reaches BeginPaint again from
        // inside its own WM_ERASEBKGND would erase forever, leaking a window DC per pass. An
        // erase still in flight for this window (pendingEraseRects) is that recursion and
        // nothing else: the entry is set when the message goes out, dropped when it completes.
        const pending = getWindowUpdateBounds(hWnd);
        const updateBounds = window
            ? (pending ?? { left: 0, top: 0, right: window.width, bottom: window.height })
            : null;
        const fErase = consumeNeedsErase(hWnd) || (pending === null && !pendingEraseRects.has(hWnd));
        clearWindowUpdate(hWnd);

        if (updateBounds && hdc) {
            const paintCtx = gdi.getDC(hdc);
            if (paintCtx) {
                paintCtx.save();
                paintCtx.beginPath();
                paintCtx.rect(
                    updateBounds.left,
                    updateBounds.top,
                    updateBounds.right - updateBounds.left,
                    updateBounds.bottom - updateBounds.top,
                );
                paintCtx.clip();
            }
        }

        if (paintTraceEnabled) logBeginEndPaint('BeginPaint', hWnd,
            `lpPaint=0x${lpPaint.toString(16)} hdc=0x${hdc.toString(16)} ` +
            `${window?.width ?? 0}x${window?.height ?? 0} fErase=${fErase ? 1 : 0} ` +
            `upd=${updateBounds
                ? `${updateBounds.left},${updateBounds.top},${updateBounds.right},${updateBounds.bottom}`
                : 'none'}`);

        if (lpPaint && window && updateBounds) {
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            view.setUint32(lpPaint, hdc, true); // hdc
            view.setUint32(lpPaint + 4, fErase ? 1 : 0, true); // fErase
            view.setInt32(lpPaint + 8, updateBounds.left, true);
            view.setInt32(lpPaint + 12, updateBounds.top, true);
            view.setInt32(lpPaint + 16, updateBounds.right, true);
            view.setInt32(lpPaint + 20, updateBounds.bottom, true);
        }

        // USER — not the caller — erases: BeginPaint sends WM_ERASEBKGND when the update
        // region was invalidated with bErase, and reports fErase=FALSE afterwards. An app
        // whose background lives in OnEraseBkgnd never draws it otherwise, and MFC's
        // CPaintDC does not erase on its own.
        if (fErase && hdc && window && !window.isSystemControl
            && beginWindowErase(hWnd, window, hdc, updateBounds)) {
            const sync = trySuspendForSyncWindowMessage(
                ctx, hWnd, WM_ERASEBKGND_PAINT, hdc, 0, 'BeginPaint:erase', 8,
                () => { pendingEraseRects.delete(hWnd); return hdc; },
            );
            if (sync.suspended) {
                if (lpPaint) {
                    new DataView(mem.buffer, mem.byteOffset, mem.byteLength)
                        .setUint32(lpPaint + 4, 0, true); // fErase: USER already erased
                }
                return {
                    value: hdc,
                    suspendedForCallback: true,
                    callbackId: sync.callbackId,
                    stackCleanup: 8,
                    skipStackCheck: true,
                    preserveCallbackReturnAddress: sync.reusedFrame,
                };
            }
        }
        pendingEraseRects.delete(hWnd);

        return hdc;
    };

    exports['EndPaint'] = (ctx, mem, args) => {
        const hWnd = args[0];
        const lpPaint = args[1];

        Logger.verbose(LogCategory.USER32, `EndPaint(0x${hWnd.toString(16)}, 0x${lpPaint.toString(16)})`);

        const gdi = System.getInstance().gdiContext;
        // A repaint is a SEQUENCE: the window background lands first and covers the
        // controls, then each control is drawn back on top — and the control half runs as
        // guest callbacks, so it spans frames. Publish the whole thing atomically or a
        // compositor samples the middle of it (controls momentarily gone).
        gdi.beginOverlayPublish();
        try {
        if (lpPaint) {
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const hdc = view.getUint32(lpPaint, true);
            const flushed = flushPaintDCToOverlay(hWnd, hdc);
            markWindowPaintCycleRan(hWnd);
            if (paintTraceEnabled) logBeginEndPaint('EndPaint', hWnd,
                `lpPaint=0x${lpPaint.toString(16)} hdc=0x${hdc.toString(16)} flush=${flushed ? 1 : 0}`);
            gdi.releaseDC(hdc);

            // Owner-draw buttons paint on TOP of the now-flushed background. Each child
            // gets its own client DC (positioned + seeded from the overlay); the guest
            // blits its tile in via WM_DRAWITEM, then we composite each onto the overlay.
            // A fully occluded window gets an empty native update region. If its parent
            // blit was suppressed above, its owner-draw children must be suppressed too;
            // otherwise only the lower window's buttons leak through the popup.
            const odWin = flushed ? getWindowByHandle(hWnd) : undefined;
            if (odWin) {
                try {
                    const ownerDraw = tryEndPaintOwnerDrawChain(ctx, mem, hWnd, odWin, {
                        createChildDC: (childHwnd) => createWindowClientDC(gdi, childHwnd),
                        flushChildDC: (childDc) => {
                            gdi.flushWindowMemoryDCToOverlay(childDc);
                            gdi.releaseDC(childDc);
                        },
                        discardChildDC: (childDc) => gdi.releaseDC(childDc),
                    });
                    // The chain took its own publish hold; it closes when the last
                    // control has painted, so the sequence stays atomic past this return.
                    if (ownerDraw) return ownerDraw;
                } catch (err) {
                    Logger.error(LogCategory.USER32,
                        `EndPaint owner-draw chain failed for hwnd=0x${hWnd.toString(16)}: ${err}`);
                }
            }
        }

        return 1;
        } finally {
            gdi.endOverlayPublish();
        }
    };

    exports['CallWindowProcA'] = (ctx, mem, args) => {
        const lpPrevWndFunc = args[0] >>> 0;
        const hWnd = args[1] >>> 0;
        const Msg = args[2] >>> 0;
        const wParam = args[3] >>> 0;
        const lParam = args[4] >>> 0;

        Logger.verboseLazy(LogCategory.USER32, () =>
            `CallWindowProcA(prev=0x${lpPrevWndFunc.toString(16)}, hwnd=0x${hWnd.toString(16)}, msg=0x${Msg.toString(16)})`);

        const stackCleanup = 5 * 4;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const returnAddr = view.getUint32(ctx.esp, true) >>> 0;

        // Sentinel WndProc: system control (Button/Static/Edit etc.) — the CLASS proc,
        // handled in JS. A subclass that leaves WM_PAINT to it (MFC's CWnd::Default →
        // m_pfnSuper) is asking for exactly Wine button.c's WM_PAINT → OB_Paint, which
        // is the only thing that can draw an owner-draw tile.
        if ((lpPrevWndFunc >>> 16) === 0xFFFF) {
            const subclassed = windows.get(hWnd);
            if (Msg === WM_PAINT && isOwnerDrawButton(subclassed)) {
                try {
                    // This thunk IS a guest callback (the subclass proc called it), so it
                    // resumes through its own RET N, not an outer suspended frame.
                    const repaint = runOwnerDrawButtonPaint(
                        ctx, mem, subclassed!, 'CallWindowProc', stackCleanup,
                        { returnAddr, postEsp: (ctx.esp + 4 + stackCleanup) >>> 0 });
                    if (repaint) return repaint;
                } catch (err) {
                    Logger.error(LogCategory.USER32,
                        `CallWindowProc owner-draw paint failed hwnd=0x${hWnd.toString(16)}: ${err}`);
                }
            }
            if (Msg === WM_PAINT && subclassed?.isSystemControl && subclassed.wndProcSubclassed
                && !isOwnerDrawButton(subclassed)) {
                clearWindowUpdate(hWnd);
                handleSystemControlMessage(subclassed, WM_PAINT, wParam, 0, mem);
                return { value: 0, stackCleanup };
            }
            Logger.verbose(LogCategory.USER32,
                `CallWindowProcA: sentinel WndProc 0x${lpPrevWndFunc.toString(16)}, returning 0`);
            return { value: 0, stackCleanup };
        }

        const system = System.getInstance();
        const callbackManager = system.process?.dispatcher?.callbackManager;
        if (!callbackManager || lpPrevWndFunc === 0) return 0;

        const first = callbackManager.invokeCallback(
            lpPrevWndFunc,
            [hWnd, Msg, wParam, lParam],
            0,
            undefined,
            false,
            'CallWindowProcA',
            undefined,
            {
                directThunkReturn: {
                    returnAddr,
                    postEsp: (ctx.esp + 4 + stackCleanup) >>> 0,
                    complete: (wndRet: number): number | null => {
                        if (Msg === WM_SIZE && getWindowByHandle(hWnd)?.guestCustomPaint) {
                            requestGuestDialogPaint(hWnd);
                        }
                        return wndRet >>> 0;
                    },
                },
            },
        );
        if (!first.callbackId) return { value: 0, stackCleanup };

        // CallWindowProc is a nested guest call, not the end of the outer
        // DispatchMessage/SendMessage callback.  Return through this thunk's own
        // continuation so the subclass WndProc resumes with the callee's EAX.
        return {
            value: 0,
            suspendedForCallback: true,
            callbackId: first.callbackId,
            stackCleanup,
            skipStackCheck: true,
            preserveCallbackReturnAddress: true,
        };
    };

    exports['CallWindowProcW'] = exports['CallWindowProcA'];

    // RegisterHotKey / UnregisterHotKey - stubs (no hotkey support needed)
    exports['RegisterHotKey'] = (ctx, mem, args) => {
        Logger.verbose(LogCategory.USER32, `RegisterHotKey(0x${args[0].toString(16)}, ${args[1]}, 0x${args[2].toString(16)}, 0x${args[3].toString(16)})`);
        return 1; // TRUE = success
    };
    exports['UnregisterHotKey'] = (ctx, mem, args) => {
        Logger.verbose(LogCategory.USER32, `UnregisterHotKey(0x${args[0].toString(16)}, ${args[1]})`);
        return 1; // TRUE = success
    };

    // CallWindowProcA/W — duplicate stub removed; proper callback implementation is above (line ~1005)

    // Focus / Active window management

    exports['SetActiveWindow'] = (ctx, mem, args) => {
        const hWnd = args[0];
        Logger.log(LogCategory.USER32, `SetActiveWindow(0x${hWnd.toString(16)})`);
        return activateTopLevelWindow(hWnd);
    };

    exports['GetActiveWindow'] = (ctx, mem, args) => {
        const hwnd = System.getInstance().windowManager.getActiveHwnd();
        Logger.verbose(LogCategory.USER32, `GetActiveWindow() -> 0x${hwnd.toString(16)}`);
        return hwnd;
    };

    exports['SetForegroundWindow'] = (ctx, mem, args) => {
        const hWnd = args[0];
        Logger.log(LogCategory.USER32, `SetForegroundWindow(0x${hWnd.toString(16)})`);
        const { topLevel, focusHwnd } = resolveForegroundTargets(hWnd);
        const wm = System.getInstance().windowManager;
        if (topLevel && wm.getActiveHwnd() === topLevel && needsActivationDelivery(focusHwnd)) {
            markPendingActivation(focusHwnd);
        }
        setForegroundWithFocus(topLevel, focusHwnd);
        return 1; // TRUE
    };

    exports['GetForegroundWindow'] = (ctx, mem, args) => {
        const hwnd = System.getInstance().windowManager.getForegroundHwnd();
        Logger.verbose(LogCategory.USER32, `GetForegroundWindow() -> 0x${hwnd.toString(16)}`);
        return hwnd;
    };

    // GetDesktopWindow: UT99 WinDrv uses this; returning 0x1 pseudo-handle may confuse
    // games that pass the result to other APIs expecting a real window handle.
    // Revert to returning the active window (fallback to 0x10000 shell desktop).
    exports['GetDesktopWindow'] = () => {
        return System.getInstance().windowManager.getActiveHwnd() || DESKTOP_HWND;
    };

    exports['SetFocus'] = (ctx, mem, args) => {
        const hWnd = args[0];
        Logger.log(LogCategory.USER32, `SetFocus(0x${hWnd.toString(16)})`);
        // Faithful Win32: SetFocus sets the focus window (a CHILD is allowed) and sends
        // WM_KILLFOCUS/WM_SETFOCUS. It does not choose a different top-level window —
        // but it DOES activate the one it focuses into when that is not already the
        // active window (Wine input.c:2189, "activate hwndTop if needed"), which is how
        // a game that only ever calls SetFocus on its main window is told it is active.
        const wm = System.getInstance().windowManager;
        if (hWnd) {
            const { topLevel } = resolveForegroundTargets(hWnd);
            if (topLevel && topLevel !== wm.getActiveHwnd()) activateTopLevelWindow(topLevel);
        }
        return wm.setFocus(hWnd);
    };

    exports['GetFocus'] = (ctx, mem, args) => {
        const hwnd = System.getInstance().windowManager.getFocusHwnd();
        Logger.verbose(LogCategory.USER32, `GetFocus() -> 0x${hwnd.toString(16)}`);
        return hwnd;
    };

    // GetLastActivePopup — returns the most recently active owned popup of hWnd,
    // or hWnd itself if no owned popup was ever activated.
    exports['GetLastActivePopup'] = (ctx, mem, args) => {
        const hWnd = args[0];
        const wnd = windows.get(hWnd);
        if (!wnd) {
            Logger.warn(LogCategory.USER32, `GetLastActivePopup(0x${hWnd.toString(16)}): unknown hwnd`);
            return hWnd;
        }
        // If a tracked popup is still alive, return it; otherwise fall back to hWnd.
        const popup = wnd.lastActivePopupHwnd;
        const result = (popup && windows.has(popup)) ? popup : hWnd;
        Logger.verbose(LogCategory.USER32, `GetLastActivePopup(0x${hWnd.toString(16)}) -> 0x${result.toString(16)}`);
        return result;
    };

    exports['BringWindowToTop'] = (ctx, mem, args) => {
        const hWnd = args[0];
        Logger.verbose(LogCategory.USER32, `BringWindowToTop(0x${hWnd.toString(16)})`);
        System.getInstance().windowManager.bringWindowToTop(hWnd);
        return 1; // TRUE
    };

    exports['LockWindowUpdate'] = (ctx, mem, args) => {
        const hWnd = args[0] >>> 0;
        Logger.verbose(LogCategory.USER32, `LockWindowUpdate(0x${hWnd.toString(16)})`);
        // Unlock does not invent paint — guest Invalidate/RedrawWindow owns that (Wine/NT).
        return tryLockWindowUpdate(hWnd) ? 1 : 0;
    };

    exports['SetScrollPos'] = (ctx, mem, args) => {
        const hWnd = args[0];
        const nBar = args[1];
        const nPos = args[2];
        const bRedraw = args[3];
        Logger.verbose(LogCategory.USER32, `SetScrollPos(0x${hWnd.toString(16)}, ${nBar}, ${nPos}, ${bRedraw})`);
        return setScrollBarPos(hWnd, nBar, nPos);
    };

    exports['GetScrollPos'] = (ctx, mem, args) => getScrollPos(args[0] >>> 0, args[1] | 0);

    exports['SetScrollRange'] = (ctx, mem, args) => {
        const hWnd = args[0] >>> 0;
        setScrollRange(hWnd, args[1] | 0, args[2] | 0, args[3] | 0);
        if (args[4]) invalidateWindow(hWnd, null, false);
        return 1;
    };

    exports['GetScrollRange'] = (ctx, mem, args) =>
        getScrollRange(mem, args[0] >>> 0, args[1] | 0, args[2] >>> 0, args[3] >>> 0) ? 1 : 0;

    // BOOL GetScrollInfo(HWND hwnd, int nBar, LPSCROLLINFO lpsi)
    exports['GetScrollInfo'] = (ctx, mem, args) =>
        readScrollInfo(mem, args[0] >>> 0, args[1] | 0, args[2] >>> 0) ? 1 : 0;

    exports['EnableScrollBar'] = (ctx, mem, args) => {
        const hWnd = args[0] >>> 0;
        const changed = enableScrollBar(hWnd, args[1] | 0, args[2] >>> 0);
        if (changed) invalidateWindow(hWnd, null, false);
        return changed ? 1 : 0;
    };

    exports['ShowScrollBar'] = (ctx, mem, args) => {
        const hWnd = args[0] >>> 0;
        showScrollBar(hWnd, args[1] | 0, !!args[2]);
        invalidateWindow(hWnd, null, false);
        return 1;
    };

    // int SetScrollInfo(HWND hwnd, int nBar, LPCSCROLLINFO lpsi, BOOL redraw)
    exports['SetScrollInfo'] = (ctx, mem, args) => {
        const hWnd = args[0] >>> 0;
        const nBar = args[1] | 0;
        const lpsi = args[2] >>> 0;
        const redraw = args[3] >>> 0;
        const prevPos = applyScrollInfo(mem, hWnd, nBar, lpsi);
        Logger.verbose(LogCategory.USER32,
            `SetScrollInfo(0x${hWnd.toString(16)}, bar=${nBar}, prev=${prevPos}, redraw=${redraw})`);
        if (redraw) {
            invalidateWindow(hWnd, null, false);
        }
        return prevPos;
    };

    exports['BeginDeferWindowPos'] = (ctx, mem, args) => {
        const nNumWindows = args[0];
        const handle = nextDeferWindowPosHandle++;
        deferWindowPosBatches.set(handle, []);
        Logger.verbose(LogCategory.USER32, `BeginDeferWindowPos(${nNumWindows}) -> 0x${handle.toString(16)}`);
        return handle;
    };

    exports['DeferWindowPos'] = (ctx, mem, args) => {
        const hWinPosInfo = args[0];
        const hWnd = args[1];
        const hWndInsertAfter = args[2];
        const x = args[3] | 0;
        const y = args[4] | 0;
        const cx = args[5];
        const cy = args[6];
        const uFlags = args[7];

        const batch = deferWindowPosBatches.get(hWinPosInfo);
        if (!batch) {
            Logger.warn(LogCategory.USER32, `DeferWindowPos: invalid hdwp=0x${hWinPosInfo.toString(16)}`);
            return 0;
        }
        batch.push({ hWnd, hWndInsertAfter, x, y, cx, cy, uFlags });

        Logger.verbose(LogCategory.USER32,
            `DeferWindowPos(0x${hWinPosInfo.toString(16)}, 0x${hWnd.toString(16)}, ...)`);
        return hWinPosInfo;
    };

    exports['EndDeferWindowPos'] = (ctx, mem, args) => {
        const hWinPosInfo = args[0];
        const batch = deferWindowPosBatches.get(hWinPosInfo);
        if (!batch) {
            Logger.warn(LogCategory.USER32, `EndDeferWindowPos: invalid hdwp=0x${hWinPosInfo.toString(16)}`);
            return 0;
        }
        deferWindowPosBatches.delete(hWinPosInfo);

        // EndDeferWindowPos is one synchronous USER transaction, but every member
        // still receives the normal mutable WM_WINDOWPOSCHANGING -> apply ->
        // WM_WINDOWPOSCHANGED protocol. Reuse one suspended frame and append each
        // callback to it; bypassing this path made deferred layouts observably
        // different from SetWindowPos.
        let index = 0;
        let sharedFrameId = 0;
        let firstSuspension: any = null;
        const advance = (): number | null => {
            while (index < batch.length) {
                const entry = batch[index++]!;
                const result = setWindowPosImpl(ctx, mem, [
                    entry.hWnd, entry.hWndInsertAfter, entry.x, entry.y,
                    entry.cx, entry.cy, entry.uFlags,
                ], 4, sharedFrameId, advance, frameId => { sharedFrameId = frameId; });
                if (result && typeof result === 'object' && result.suspendedForCallback) {
                    if (!firstSuspension) firstSuspension = result;
                    return null;
                }
                if (result === null) return null;
            }
            Logger.verbose(LogCategory.USER32,
                `EndDeferWindowPos(0x${hWinPosInfo.toString(16)}) -> TRUE`);
            return 1;
        };

        const immediate = advance();
        return firstSuspension ?? immediate ?? 1;
    };

    /**
     * WM_PAINT is not a queued message on Windows — USER GENERATES it while the update
     * region is non-empty, so validating the region retracts it (Wine: NtUserValidateRect
     * is redraw_window with RDW_VALIDATE). We materialise it into the queue, which means
     * validation has to take it back out; otherwise PeekMessage never returns 0.
     *
     * A pump written as `while (PeekMessage(...)) {...}` then NEVER RETURNS, and the loop
     * around it — the one that polls "is the dialog finished?" — is never reached again.
     * Tiberian Sun's Select Campaign records the Cancel and stays on screen forever
     * because of exactly that, and it looks like dead input rather than a paint bug.
     */
    const retractPaintIfValidated = (hWnd: number): void => {
        if (!hWnd || hasPendingUpdate(hWnd)) return;
        System.getInstance().windowManager.clearPaintMessage(hWnd);
    };

    exports['ValidateRect'] = (ctx, mem, args) => {
        const hWnd = args[0];
        const lpRect = args[1];
        Logger.verbose(LogCategory.USER32, `ValidateRect(0x${hWnd.toString(16)}, 0x${lpRect.toString(16)})`);
        if (!hWnd) return 0;
        const rect = lpRect ? readClientRectFromMem(mem, lpRect) : null;
        const win = windows.get(hWnd);
        if (!lpRect && win?.wndProc && hasPendingUpdate(hWnd)
            && ((win.overlayOnFlipScreen && isDialogLikeWindow(win)) || (win.isSystemControl && win.wndProcSubclassed))) {
            win.guestValidatedPaint = true;
        }
        validateWindow(hWnd, rect);
        retractPaintIfValidated(hWnd);
        return 1; // TRUE
    };

    exports['GetUpdateRect'] = (ctx, mem, args) => {
        const hWnd = args[0] >>> 0;
        const lpRect = args[1] >>> 0;
        const bErase = args[2] >>> 0;
        Logger.verboseLazy(LogCategory.USER32, () =>
            `GetUpdateRect(0x${hWnd.toString(16)}, 0x${lpRect.toString(16)}, ${bErase})`);

        const bounds = getWindowUpdateBounds(hWnd);
        if (!bounds) return 0; // FALSE

        if (lpRect) {
            writeClientRectToMem(mem, lpRect, bounds);
        }
        if (bErase) eraseUpdateBackground(hWnd);
        return 1; // TRUE
    };

    // Win32: bErase=TRUE erases the background within the update region.
    const eraseUpdateBackground = (hWnd: number): void => {
        const win = windows.get(hWnd);
        if (win && isDialogLikeWindow(win)) {
            repaintDialogOverlayIfVisible(hWnd);
        }
    };

    // int GetUpdateRgn(HWND, HRGN, BOOL bErase): copies the update region, in client
    // coordinates, into the caller's region and returns its type. RollerCoaster Tycoon's
    // WM_PAINT handler picks what to redraw from the type: its paint rect on SIMPLEREGION,
    // each GetRegionData rect on COMPLEXREGION, nothing on NULLREGION/ERROR.
    exports['GetUpdateRgn'] = (ctx, mem, args) => {
        const hWnd = args[0] >>> 0;
        const hRgn = args[1] >>> 0;
        const bErase = args[2] >>> 0;
        if (!windows.has(hWnd)) return 0; // ERROR

        // Validation can leave pieces that tile one rectangle; coalesce them so the
        // type is SIMPLEREGION whenever the region is a single rectangle. One rect or
        // none is already canonical.
        const raw = makeClipRegion(getWindowUpdateQuads(hWnd));
        const region = raw.rects.length > 4 ? normalizeClipRegion(raw) : raw;
        if (!setRegionContents(hRgn, region)) return 0; // ERROR
        if (bErase && region.rects.length > 0) eraseUpdateBackground(hWnd);

        const type = clipRegionType(region);
        Logger.verboseLazy(LogCategory.USER32, () =>
            `GetUpdateRgn(0x${hWnd.toString(16)}, 0x${hRgn.toString(16)}, ${bErase}) -> ${type}`);
        return type;
    };

    exports['ShowOwnedPopups'] = (ctx, mem, args) => {
        const hWnd = args[0];
        const fShow = args[1];
        Logger.verbose(LogCategory.USER32, `ShowOwnedPopups(0x${hWnd.toString(16)}, ${fShow})`);
        return 1; // TRUE
    };

    exports['RedrawWindow'] = (ctx, mem, args) => {
        const hWnd = args[0];
        const flags = args[3] >>> 0;

        const RDW_INVALIDATE = 0x0001;
        const RDW_ERASE = 0x0004;
        const RDW_ALLCHILDREN = 0x0080;
        const RDW_UPDATENOW = 0x0100;

        Logger.verbose(LogCategory.USER32,
            `RedrawWindow(0x${hWnd.toString(16)} flags=0x${flags.toString(16)})`);

        // HL launcher (FUN_00425310): RedrawWindow(hwnd, NULL, NULL, 0x180) after btns_main.bmp load.
        const needsPaint = (flags & (RDW_INVALIDATE | RDW_ERASE | RDW_UPDATENOW)) !== 0;
        if (!needsPaint) return 1;

        const system = System.getInstance();
        let queuedPaints = 0;
        const queuePaint = (hwnd: number) => {
            const win = windows.get(hwnd);
            if (!win?.visible) return;
            if (win.guestCustomPaint) {
                requestGuestDialogPaint(hwnd);
            } else {
                system.windowManager.postMessage(hwnd, WM_PAINT, 0, 0);
            }
            queuedPaints++;
        };

        const win = windows.get(hWnd);

        // Owner-draw button self-repaint (e.g. a hover-glow timer calling
        // RedrawWindow(button, NULL, NULL, RDW_INVALIDATE|RDW_UPDATENOW)). Our owner-draw
        // buttons are painted by the PARENT's WM_DRAWITEM, not the button's own WM_PAINT,
        // so posting WM_PAINT to the button (the default path below) would not redraw the
        // tile. Re-run just this button's WM_DRAWITEM into a seeded child DC instead. The
        // guest computes any glow blend from the button object's own timing state.
        if (isOwnerDrawButton(win) && (flags & RDW_INVALIDATE) !== 0) {
            try {
                const stackCleanup = 4 * 4; // RedrawWindow(hWnd, lpRect, hrgn, flags)
                const repaint = runOwnerDrawButtonPaint(
                    ctx, mem, win!, 'RedrawWindow', stackCleanup);
                if (repaint) {
                    system.scheduler.wakeMessageWaiters();
                    return repaint;
                }
            } catch (err) {
                Logger.error(LogCategory.USER32,
                    `RedrawWindow owner-draw repaint failed hwnd=0x${hWnd.toString(16)}: ${err}`);
            }
            // Owner-draw button repaint was skipped (occluded by an active modal dialog, or
            // not paintable) — do NOT fall through to post WM_PAINT (it would re-enter and
            // could ghost the button over the dialog on top). Treat as handled.
            return 1;
        }

        const sendPaintNow = (flags & RDW_UPDATENOW) !== 0
            && !!win?.visible
            && !!win.wndProc
            && !win.isSystemControl;

        if (!sendPaintNow) {
            queuePaint(hWnd);
        }
        if (flags & RDW_ALLCHILDREN) {
            if (win) {
                for (const childHwnd of win.children) {
                    queuePaint(childHwnd);
                }
            }
        }

        if (sendPaintNow && win) {
            const clearedPending = system.windowManager.clearPaintMessage(hWnd);
            const hasFreshInvalidate = (flags & (RDW_INVALIDATE | RDW_ERASE)) !== 0;
            const callbackManager = system.process?.dispatcher?.callbackManager;
            if (!clearedPending && !hasFreshInvalidate) {
                Logger.log(LogCategory.USER32,
                    `RedrawWindow: RDW_UPDATENOW no pending paint hwnd=0x${hWnd.toString(16)}`);
            } else if (callbackManager) {
                const stackCleanup = 4 * 4;
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                const thunkReturnAddr = view.getUint32(ctx.esp, true);
                const frameId = callbackManager.saveSuspendedThunkContext(
                    { ...ctx, returnAddr: thunkReturnAddr },
                    stackCleanup,
                    'RedrawWindow:WM_PAINT'
                );
                if (frameId !== 0) {
                    const prevActive = system.windowManager.getActiveHwnd();
                    const skipActivationDuringInit = isDialogInitInProgress(hWnd);
                    const activationSteps: ActivationStep[] =
                        !skipActivationDuringInit && needsActivationDelivery(hWnd)
                            ? buildPendingActivationSteps(hWnd, win.wndProc, prevActive)
                            : [];
                    if (skipActivationDuringInit && needsActivationDelivery(hWnd)) {
                        Logger.log(LogCategory.USER32,
                            `RedrawWindow: defer activation (WM_INITDIALOG in progress) hwnd=0x${hWnd.toString(16)}`);
                    }
                    if (activationSteps.length > 0 && prevActive !== hWnd) {
                        system.windowManager.setActiveWindow(hWnd);
                    }

                    let activationStep = 0;
                    const deliverPaint = (wndRet: number): number | null => {
                        Logger.log(LogCategory.USER32,
                            `RedrawWindow: RDW_UPDATENOW WM_PAINT returned 0x${(wndRet >>> 0).toString(16)} ` +
                            `hwnd=0x${hWnd.toString(16)}`);
                        return 1;
                    };
                    const sendPaint = (): ReturnType<typeof callbackManager.invokeCallback> => {
                        Logger.log(LogCategory.USER32,
                            `RedrawWindow: RDW_UPDATENOW sending WM_PAINT hwnd=0x${hWnd.toString(16)} ` +
                            `wndProc=0x${win.wndProc.toString(16)} clearedPending=${clearedPending ? 1 : 0}`);
                        return callbackManager.invokeCallback(
                            win.wndProc,
                            [hWnd, WM_PAINT, 0, 0],
                            0,
                            deliverPaint,
                            false,
                            'RedrawWindow:WM_PAINT',
                            frameId
                        );
                    };
                    const continueActivationChain = (_ret: number): number | null => {
                        if (activationStep < activationSteps.length) {
                            const step = activationSteps[activationStep]!;
                            activationStep++;
                            const wndProc = resolveActivationWndProc(step.hwnd, step.wndProc);
                            Logger.log(LogCategory.USER32,
                                `deliverActivation[during-init]: hwnd=0x${step.hwnd.toString(16)} msg=0x${step.msg.toString(16)} ` +
                                `wParam=0x${step.wParam.toString(16)} lParam=0x${step.lParam.toString(16)} ` +
                                `wndProc=0x${wndProc.toString(16)}`);
                            callbackManager.invokeCallback(
                                wndProc,
                                [step.hwnd, step.msg, step.wParam, step.lParam],
                                0,
                                continueActivationChain,
                                false,
                                'RedrawWindow:activation',
                                frameId
                            );
                            return null;
                        }
                        markActivationDelivered(hWnd);
                        sendPaint();
                        return null;
                    };

                    let first;
                    if (activationSteps.length > 0) {
                        const step = activationSteps[activationStep]!;
                        activationStep++;
                        const wndProc = resolveActivationWndProc(step.hwnd, step.wndProc);
                        Logger.log(LogCategory.USER32,
                            `deliverActivation[during-init]: hwnd=0x${step.hwnd.toString(16)} msg=0x${step.msg.toString(16)} ` +
                            `wParam=0x${step.wParam.toString(16)} lParam=0x${step.lParam.toString(16)} ` +
                            `wndProc=0x${wndProc.toString(16)}`);
                        first = callbackManager.invokeCallback(
                            wndProc,
                            [step.hwnd, step.msg, step.wParam, step.lParam],
                            0,
                            continueActivationChain,
                            false,
                            'RedrawWindow:activation',
                            frameId
                        );
                    } else {
                        first = sendPaint();
                    }
                    if (first.callbackId !== 0) {
                        system.scheduler.wakeMessageWaiters();
                        return {
                            value: 1,
                            suspendedForCallback: true,
                            callbackId: first.callbackId,
                            stackCleanup,
                            skipStackCheck: true,
                        };
                    }
                    Logger.warn(LogCategory.USER32,
                        `RedrawWindow: RDW_UPDATENOW invokeCallback failed hwnd=0x${hWnd.toString(16)}`);
                } else {
                    Logger.warn(LogCategory.USER32,
                        `RedrawWindow: failed to save suspended frame hwnd=0x${hWnd.toString(16)}`);
                }
            }

            if (clearedPending || hasFreshInvalidate) {
                queuePaint(hWnd);
            }
        }

        if ((flags & RDW_UPDATENOW) !== 0) {
            Logger.log(LogCategory.USER32,
                `RedrawWindow: RDW_UPDATENOW queuedPaints=${queuedPaints} hwnd=0x${hWnd.toString(16)}`);
        }
        system.scheduler.wakeMessageWaiters();
        return 1;
    };

    exports['ExcludeUpdateRgn'] = (ctx, mem, args) => {
        const hdc = args[0];
        const hWnd = args[1];
        Logger.verbose(LogCategory.USER32, `ExcludeUpdateRgn(0x${hdc.toString(16)}, 0x${hWnd.toString(16)})`);
        return 1; // SIMPLEREGION
    };

    registerWindowQueryExports(exports);
    registerWindowPropExports(exports);
    registerWindowGeometryExports(exports, {
        repaintParentDialogIfSystemControlGeometryChanged,
        applyWindowPlacement: (ctx, mem, hWnd, showCmd, normalRect) => {
            let placementFrameId = 0;
            const showPlacement = (): number | null => {
                const shown = showWindowImpl(ctx, hWnd, showCmd, 8, 1, placementFrameId);
                return shown && typeof shown === 'object' && shown.suspendedForCallback
                    ? null
                    : 1;
            };
            if (!normalRect) return showWindowImpl(ctx, hWnd, showCmd, 8, 1);
            const win = windows.get(hWnd);
            if (!win) return 0;
            const placementParent = win.parent ? windows.get(win.parent) : undefined;
            const parentOrigin = placementParent
                ? getAbsoluteWindowPosition(placementParent)
                : { x: 0, y: 0 };
            return setWindowPosImpl(ctx, mem, [
                hWnd,
                0,
                normalRect.left - parentOrigin.x,
                normalRect.top - parentOrigin.y,
                Math.max(0, normalRect.right - normalRect.left),
                Math.max(0, normalRect.bottom - normalRect.top),
                0x0004 /* SWP_NOZORDER */ | 0x0010 /* SWP_NOACTIVATE */,
            ], 8, 0, showPlacement, frameId => { placementFrameId = frameId; });
        },
    });
    registerWindowDrawingExports(exports);
    registerDrawStateExports(exports);


    return exports;
}

/** Hot launcher-loop reads/no-ops that do not need argument marshaling or a boundary per call. */
export function registerFastPathWindowFunctions(dispatcher: HleDispatcher): void {
    if (!dispatcher || typeof dispatcher.registerFastPath !== 'function') return;

    const getForeground: FastPathImplementation = () =>
        System.getInstance().windowManager.getForegroundHwnd();

    const showCursor: FastPathImplementation = (esp: number, view: DataView) => {
        const beforeVisible = isGuestCursorVisible();
        const next = updateCursorDisplayCount(view.getUint32(esp + 4, true) !== 0 ? 1 : -1);
        if (beforeVisible !== isGuestCursorVisible()) syncHostCursorToGuestState();
        return next;
    };

    const showWindowNoop: FastPathImplementation = (esp: number, view: DataView) => {
        const hwnd = view.getUint32(esp + 4, true);
        const cmd = view.getInt32(esp + 8, true);
        const win = windows.get(hwnd);
        if (!win) return null;
        // A pending wShowWindow belongs to the first top-level ShowWindow and has to be
        // spent there, so the call cannot be answered from the visible/flags state alone.
        if (hasPendingStartupShowWindow()) return null;
        const visible = (win.style & 0x10000000) !== 0;
        if (cmd === 0 && !visible) return 0;
        if (cmd === 5 && visible) return 1;
        // ShowWindow returns immediately for SW_SHOWNORMAL/SW_RESTORE when an
        // already-visible window is neither minimized nor maximized (Wine show_window
        // has the same early-out; the return value is the previous visibility).
        if ((cmd === 1 || cmd === 9) && visible
            && (win.style & (0x20000000 | 0x01000000)) === 0) return 1;
        return null;
    };

    dispatcher.registerFastPath('user32', 'GetForegroundWindow', getForeground, { trivial: true });
    dispatcher.registerFastPath('user32', 'ShowCursor', showCursor, { trivial: true });
    dispatcher.registerFastPath('user32', 'ShowWindow', showWindowNoop, { trivial: true });
}

export interface WindowPosState { deferBatches: Array<[number, DeferredWindowPosEntry[]]>; nextDeferHandle: number }

export function captureWindowPosState(): WindowPosState {
    if (setCursorForwardInFlight.size > 0) throw new Error('user32: a WM_SETCURSOR forward to a parent window is in flight');
    if (pendingEraseRects.size > 0) throw new Error('user32: a WM_ERASEBKGND is in flight');
    return { deferBatches: [...deferWindowPosBatches].map(([h, b]) => [h, b.map(e => ({ ...e }))]), nextDeferHandle: nextDeferWindowPosHandle };
}

export function restoreWindowPosState(s: WindowPosState): void {
    deferWindowPosBatches.clear();
    for (const [h, b] of s.deferBatches) deferWindowPosBatches.set(h, b.map(e => ({ ...e })));
    nextDeferWindowPosHandle = s.nextDeferHandle;
    setCursorForwardInFlight.clear();
    pendingEraseRects.clear();
}
