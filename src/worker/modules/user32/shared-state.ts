import { Logger, LogCategory } from "../../core/logger";
import { System } from "../../core/system";
import { EmulatorConfig } from "../../core/emulator-config-manager";
import { getActiveDeviceCursor, getActiveDeviceCursorKind } from "../../core/device-cursor";
import { resetPointerPolicy, setPointerClipped, setPointerVisibilityFacts, setPointerWarping } from "../../core/pointer-policy";
import { IDC_ARROW, getSystemCursorHandle } from "./system-cursors";
import { pickDefined, type FieldPolicy } from "../../savestate/participant";

// Window storage
export interface WindowInfo {
    handle: number;
    classId?: number;
    title: string;
    style: number;
    exStyle?: number;
    x: number;
    y: number;
    width: number;
    height: number;
    parent?: number;
    /**
     * Front-to-back order shared by paint, hit testing, and dialog navigation.
     * Also retains owned windows for teardown. Only WS_CHILD entries belong to
     * this parent's sibling list; owned popups have a separate desktop Z-order.
     *
     * So a new CHILD is APPENDED, whoever creates it: Windows puts a child at the bottom of
     * its parent's list, pinned by Wine's test_children_zorder (which runs against Windows) — creation order == list order, which is what makes a
     * template's control order the tab/group order. Inserting a child at the front instead
     * reverses the group/tab walks for that one creator's windows while leaving every other
     * creator's correct. SetWindowPos Z-order changes go through reorderChildInParent.
     */
    children: number[];
    visible: boolean;
    wndProc: number;
    userData?: number;
    /** lpParam from CreateWindowEx, retained for lifecycle diagnostics. Frameworks such as
     * Delphi attach the owning object during WM_NCCREATE through this value. */
    createParam?: number;
    cbWndExtra?: number;
    extraBytes?: Uint32Array;
    hMenu?: number;
    controlId?: number;           // DLGITEMTEMPLATE.id (for dialog child controls)
    isSystemControl?: boolean;    // true for JS-handled Button/Static/Edit
    systemControlClass?: string;  // 'Button' | 'Static' | 'Edit' | etc.
    /** Pixels are produced by a dedicated HLE subsystem (for example video frames),
     *  not by default control chrome or the generic guest WM_PAINT chain. */
    externalPaintManaged?: boolean;
    lastActivePopupHwnd?: number; // last activated owned popup (for GetLastActivePopup)
    /** Win32 class name (e.g. SysAnimate32) for common-control routing. */
    nativeClassName?: string;
    /** HFONT currently assigned by WM_SETFONT / dialog-template DS_SETFONT. */
    fontHandle?: number;
    /** RegisterTouchWindow's TWF_* flags; undefined = not registered for WM_TOUCH. */
    touchWindowFlags?: number;
    /** Dialog default push button id (DM_GETDEFID / BM_SETSTYLE bookkeeping). */
    dialogDefaultId?: number;
    /** Per-dialog MapDialogRect base units (from template font / system font). */
    dialogBaseUnitX?: number;
    dialogBaseUnitY?: number;
    /** Guest WM_PAINT / GetDC drew client pixels; preserve that client area on repaint. */
    guestCustomPaint?: boolean;
    /** A paint cycle has COMPLETED for this window at least once (its own BeginPaint /
     *  EndPaint, or DefWindowProc's default paint). Until then `guestCustomPaint === false`
     *  means "not yet", not "never" — the guest has had no WM_PAINT to answer — so USER's
     *  default chrome must not be published ahead of it. */
    paintCycleRan?: boolean;
    guestValidatedPaint?: boolean;
    /** A system control whose wndProc the guest replaced via SetWindowLong(GWL_WNDPROC)
     *  — i.e. it paints itself (MFC subclassing). We deliver WM_PAINT to it instead of
     *  drawing default chrome, exactly like Windows runs the control's own window proc. */
    wndProcSubclassed?: boolean;
    /** WM_SHOWWINDOW/WM_SIZE were delivered synchronously inside CreateWindowEx
     *  (Win32 order); the post-create path must not queue duplicates. */
    createSyncVisibleDelivered?: boolean;
    /** An overlapped window created hidden: the ShowWindow that first makes it visible (or
     *  changes its min/max state) sends WM_SIZE/WM_MOVE (Wine WIN_NEED_SIZE); SetWindowPos
     *  in between does not clear it. */
    sizeMovePending?: boolean;
    /** The activation chain was SENT synchronously inside CreateWindowEx (Win32 activates a
     *  window as it shows it); the post-create path must not queue it a second time. */
    createSyncActivationDelivered?: boolean;
    /** False until WM_ACTIVATE is delivered (CreateDialog top-level); gates RDW_UPDATENOW paint. */
    activationDelivered?: boolean;
    /** A modeless root owns its initial activation until WM_INITDIALOG returns. */
    dialogInitInProgress?: boolean | 'modeless' | 'activate';
    /** True while CreateWindowEx WM_NCCREATE/WM_CREATE callbacks are in flight. */
    createInProgress?: boolean;
    /** DestroyWindow posted WM_DESTROY/WM_NCDESTROY; the window stays in the maps until
     *  WM_NCDESTROY is dispatched to its wndProc (so MFC's OnNcDestroy detaches the CWnd
     *  from afxMapHWND), then it is finalized/removed. See window.ts DestroyWindow. */
    pendingDestroy?: boolean;
    /** Native dialog shown while the DDraw flip chain owns the screen (exclusive
     *  fullscreen). The presenter composites these windows' rects from the GDI overlay
     *  on top of every flip, and mouse routing prefers them. See dialog-overlay.ts. */
    overlayOnFlipScreen?: boolean;
    /** Screen rect the last full overlay paint of this window covered. The flat overlay
     *  has no per-window layer, so a paint that covers LESS than the previous one leaves
     *  the difference behind for good; this is what the next paint erases. */
    lastOverlayFillBounds?: { x: number; y: number; w: number; h: number };
}

export function markGuestCustomPaint(hwnd: number): void {
    const win = windows.get(hwnd);
    if (win) win.guestCustomPaint = true;
}

/** A BeginPaint/EndPaint pair (the guest's own, or DefWindowProc's) finished for `hwnd`. */
export function markWindowPaintCycleRan(hwnd: number): void {
    const win = windows.get(hwnd);
    if (win) win.paintCycleRan = true;
}

// Win32: destroying a window destroys all timers it owns. The timer map lives in
// message.ts (createMessageExports closure), so it registers this killer and
// DestroyWindow (window.ts) calls killWindowTimers(hwnd). Without it, a SetTimer'd
// window that's destroyed (e.g. HL's owner-draw skill button with an active hover
// timer, destroyed by EndDialog) leaves an orphan timer posting WM_TIMER to
// the dead hwnd → MFC FromHandlePermanent returns its freed CWnd → garbage vtable
// call → crash.
// @transient(wiring set at module init)
let windowTimerKiller: ((hwnd: number) => void) | null = null;
export function registerWindowTimerKiller(fn: (hwnd: number) => void): void {
    windowTimerKiller = fn;
}
export function killWindowTimers(hwnd: number): void {
    windowTimerKiller?.(hwnd >>> 0);
}

// USER restarts an expired timer only when its WM_TIMER is REMOVED from the queue, by
// whichever loop removes it — the timer map lives in message.ts, the modal dialog pump
// in dialog.ts retrieves messages without going through Get/PeekMessage.
type RemovedTimerMessage = { hwnd: number; message: number; wParam: number; lParam: number; generatedTimer?: boolean; timerEpoch?: number };
// @transient(cross-module wiring: createMessageExports registers it, the timer map it reaches lives in that factory)
let removedTimerHook: ((msg: RemovedTimerMessage) => void) | null = null;
export function registerRemovedTimerHook(fn: (msg: RemovedTimerMessage) => void): void {
    removedTimerHook = fn;
}
export function noteTimerMessageRemoved(msg: RemovedTimerMessage): void {
    removedTimerHook?.(msg);
}

// Deferred-destroy finalizer: window.ts registers the real teardown (remove from the
// user32 + WindowManager maps); message.ts DispatchMessageW calls it once WM_NCDESTROY
// has been delivered to the window's wndProc. Cross-module hook (same pattern as the
// timer killer). See window.ts DestroyWindow.
// @transient(wiring set at module init)
let windowDestroyFinalizer: ((hwnd: number) => void) | null = null;
export function registerWindowDestroyFinalizer(fn: (hwnd: number) => void): void {
    windowDestroyFinalizer = fn;
}
/** Extra per-HWND state stores (edit-control, ...) registered to avoid import cycles. */
// @transient(wiring set at module init)
const extraControlStatePurgers: Array<(hwnd: number) => void> = [];
export function registerControlStatePurger(fn: (hwnd: number) => void): void {
    extraControlStatePurgers.push(fn);
}

/** Purge per-HWND control state so HWND reuse cannot inherit stale check/list/dropdown. */
export function purgeControlState(hwnd: number): void {
    const h = hwnd >>> 0;
    buttonCheckStates.delete(h);
    listControlStates.delete(h);
    trackbarStates.delete(h);
    controlImageHandles.delete(h);
    for (const purge of extraControlStatePurgers) purge(h);
}

/** Modules holding per-HWND state of their own (ole32 drag-drop, ...). Same cross-module
 *  hook pattern as the purgers above — handles are pool-reused, so a registration left
 *  behind would be inherited by whatever window later gets this handle. */
// @transient(wiring set at module init)
const windowDestroyObservers: Array<(hwnd: number) => void> = [];
export function registerWindowDestroyObserver(fn: (hwnd: number) => void): void {
    windowDestroyObservers.push(fn);
}

export function finalizeWindowDestroy(hwnd: number): void {
    purgeControlState(hwnd);
    for (const observe of windowDestroyObservers) observe(hwnd >>> 0);
    // Handles are pool-reused: a retained client image left behind would be restored under
    // a DIFFERENT window that later gets this handle.
    System.getInstance().gdiContext?.dropWindowClientBacking?.(hwnd >>> 0);
    windowDestroyFinalizer?.(hwnd >>> 0);
}

// @participant(user32)
export const windows: Map<number, WindowInfo> = new Map();

export function getWindowByHandle(handle: number): WindowInfo | undefined {
    return windows.get(handle);
}

/**
 * A subclassed STATIC commonly paints transparent text over its parent's pixels.
 * Its temporary paint DC must therefore start from the parent's retained client,
 * not from the STATIC's previous completed frame (which already contains the glyphs).
 */
export function shouldSeedPaintFromParent(window: WindowInfo): boolean {
    if (window.parent === undefined) return false;
    if (window.wndProcSubclassed === true
        && window.systemControlClass?.toLowerCase() === 'static') return true;

    // A page HWND hosted by an image STATIC starts with the host's pixels. Using
    // a fresh COLOR_BTNFACE backing here leaks a seam at the ancestor clip and
    // loses the bitmap when pages are hidden/shown.
    const parent = windows.get(window.parent);
    return parent?.systemControlClass?.toLowerCase() === 'static'
        && controlImageHandles.has(parent.handle);
}

export function findChildByControlId(
    parentHwnd: number,
    controlId: number,
    visited: Set<number> = new Set<number>(),
): WindowInfo | undefined {
    if (visited.has(parentHwnd)) return undefined;
    visited.add(parentHwnd);

    const parent = windows.get(parentHwnd);
    if (!parent) return undefined;
    for (const childHwnd of parent.children) {
        const child = windows.get(childHwnd);
        if (!child) continue;
        if (child.controlId === controlId) return child;
        const nested = findChildByControlId(childHwnd, controlId, visited);
        if (nested) return nested;
    }
    return undefined;
}

/** HWND_TOP / HWND_BOTTOM sentinels for child Z-order (unsigned as guest passes them). */
const HWND_TOP = 0;
const HWND_BOTTOM = 1;
const HWND_TOPMOST = -1;
const HWND_NOTOPMOST = -2;

/**
 * NT ValidateWindowPos rejects HWND_TOPMOST/HWND_NOTOPMOST for child windows.
 * Since validation happens before any WINDOWPOS member is applied, the whole request
 * (including move, size, and visibility flags) becomes a no-op. SWP_NOZORDER makes
 * hWndInsertAfter irrelevant, so the request remains valid in that case.
 */
export function isWindowPosZOrderRequestValid(window: WindowInfo, insertAfter: number, flags: number): boolean {
    const SWP_NOZORDER = 0x0004;
    const WS_CHILD = 0x40000000;
    if ((flags & SWP_NOZORDER) !== 0) return true;

    const ia = insertAfter | 0;
    const isChild = (window.style & WS_CHILD) !== 0;
    if (isChild && (ia === HWND_TOPMOST || ia === HWND_NOTOPMOST)) return false;
    if (ia === HWND_TOP || ia === HWND_BOTTOM || ia === HWND_TOPMOST || ia === HWND_NOTOPMOST) return true;

    const sibling = windows.get(insertAfter >>> 0);
    if (!sibling) return false;
    if (isChild) {
        return (sibling.style & WS_CHILD) !== 0 && sibling.parent === window.parent;
    }
    return (sibling.style & WS_CHILD) === 0;
}

/**
 * Reorder a child within its parent's children[] (front to back).
 * Mirrors SetWindowPos Z-order for WS_CHILD windows.
 */
export function reorderChildInParent(childHwnd: number, insertAfter: number): void {
    const child = windows.get(childHwnd);
    if (!child?.parent) return;
    const parent = windows.get(child.parent);
    if (!parent) return;

    const children = parent.children;
    const idx = children.indexOf(childHwnd);
    if (idx < 0) return;
    children.splice(idx, 1);

    const ia = insertAfter | 0;
    if (ia === HWND_TOP || ia === HWND_TOPMOST) {
        children.unshift(childHwnd);
        return;
    }
    if (ia === HWND_BOTTOM || ia === 1) {
        children.push(childHwnd);
        return;
    }
    const afterIdx = children.indexOf(ia >>> 0);
    if (afterIdx >= 0) {
        children.splice(afterIdx + 1, 0, childHwnd);
    } else {
        children.push(childHwnd);
    }
}

export function isChildOf(win: WindowInfo | undefined, parent: number): boolean {
    return !!win && win.parent === parent && (win.style & 0x40000000 /* WS_CHILD */) !== 0;
}

// Crossing into the desktop list mid-walk can send a recursive enumerator back to its root.
function scanChildren(parent: WindowInfo, start: number, step: number): number {
    const children = parent.children;
    for (let i = start; i >= 0 && i < children.length; i += step) {
        const hwnd = children[i]!;
        if (isChildOf(windows.get(hwnd), parent.handle)) return hwnd;
    }
    return 0;
}

export function getTopChild(hwnd: number): number {
    const parent = windows.get(hwnd);
    return parent ? scanChildren(parent, 0, 1) : 0;
}

/** FIRST/LAST/NEXT/PREV use one complete sibling list, including owned desktop popups. */
export function getZOrderWindow(hwnd: number, relation: 'first' | 'last' | 'next' | 'prev'): number {
    const win = windows.get(hwnd);
    if (!win) return 0;
    if ((win.style & 0x40000000 /* WS_CHILD */) === 0) {
        return System.getInstance().windowManager.getZOrderWindow(hwnd, relation);
    }
    const parent = windows.get(win.parent ?? 0);
    if (!parent) return 0;
    const idx = parent.children.indexOf(hwnd);
    if (idx < 0) return 0;
    const step = relation === 'last' || relation === 'prev' ? -1 : 1;
    const start = relation === 'first' ? 0 : relation === 'last' ? parent.children.length - 1 : idx + step;
    return scanChildren(parent, start, step);
}

/** GW_HWNDNEXT / GW_HWNDPREV in the window's child or desktop sibling list. */
export function getChildZOrderSibling(hwnd: number, direction: 'next' | 'prev'): number {
    return getZOrderWindow(hwnd, direction);
}

/**
 * The WS_GROUP range around hCtl in its parent's sibling list, in Z-order.
 *
 * A group starts at the nearest sibling carrying WS_GROUP at or before hCtl and ends
 * just before the next one. Both consumers of that range — GetNextDlgGroupItem and
 * BS_AUTORADIOBUTTON exclusion — must compute it identically (Wine's
 * BUTTON_CheckAutoRadioButton IS a GetNextDlgGroupItem walk), so it lives here, once.
 * Boundaries count every sibling including hidden/disabled ones; a caller applies its
 * own membership filter to what comes back.
 */
export function getGroupSiblingRange(parentHwnd: number, hCtl: number): WindowInfo[] {
    const parent = windows.get(parentHwnd);
    if (!parent) return [];
    const siblings = parent.children
        .map((h) => windows.get(h))
        .filter((c): c is WindowInfo => !!c);
    const startIdx = siblings.findIndex((c) => c.handle === hCtl);
    if (startIdx < 0) return [];

    const WS_GROUP = 0x00020000;
    let groupStart = 0;
    for (let i = 0; i <= startIdx; i++) {
        if ((siblings[i]!.style & WS_GROUP) !== 0) groupStart = i;
    }
    let groupEnd = siblings.length;
    for (let i = startIdx + 1; i < siblings.length; i++) {
        if ((siblings[i]!.style & WS_GROUP) !== 0) {
            groupEnd = i;
            break;
        }
    }
    return siblings.slice(groupStart, groupEnd);
}

/** True when any direct child is a JS-driven system control. */
export function hasSystemControlChildren(win: WindowInfo): boolean {
    for (const h of win.children) {
        if (windows.get(h)?.isSystemControl) return true;
    }
    return false;
}

/**
 * Children in the order Windows paints them: the sibling list from the head, i.e.
 * TOPMOST FIRST — Wine's server walks parent->children from the front to pick the next
 * window to send WM_PAINT to (find_child_to_repaint). Siblings do not clip each other
 * unless they carry WS_CLIPSIBLINGS, so where two overlap the one painted LAST (the
 * bottom-most, and for controls that means the last created) keeps the pixels. That is
 * not a painter's-algorithm order and must not be "corrected" into one: overlapping
 * labels in control_zoo resolve the way native Windows resolves them only in this order.
 */
export function getChildrenInPaintOrder(parentHwnd: number): number[] {
    const parent = windows.get(parentHwnd);
    if (!parent) return [];
    return [...parent.children];
}

/**
 * The LIVE sibling Z-order list — the same array reorderChildInParent mutates, handed
 * out uncopied because the WindowManager hit-test walks it at every level on every
 * pointer poll. Read-only for callers; anything that needs to keep it copies.
 *
 * `undefined` means user32 has no record of this window at all, which is a different
 * answer from "it has no children" and must not silently hide a subtree.
 */
export function getChildZOrder(parentHwnd: number): number[] | undefined {
    return windows.get(parentHwnd)?.children;
}

/** LockWindowUpdate: suppress overlay repaint while a subtree is locked. */
// @participant(user32)
let lockWindowUpdateHwnd = 0;

export function setLockWindowUpdate(hwnd: number): number {
    const prev = lockWindowUpdateHwnd;
    lockWindowUpdateHwnd = hwnd >>> 0;
    return prev;
}

export function getLockWindowUpdate(): number {
    return lockWindowUpdateHwnd;
}

/**
 * win32u NtUserLockWindowUpdate: hwnd=0 unlocks; a non-zero hwnd locks only when
 * nothing is currently locked (InterlockedCompareExchange against NULL).
 * @returns TRUE on success, FALSE if a lock is already held.
 */
export function tryLockWindowUpdate(hwnd: number): boolean {
    hwnd = hwnd >>> 0;
    if (!hwnd) {
        lockWindowUpdateHwnd = 0;
        return true;
    }
    if (lockWindowUpdateHwnd !== 0) return false;
    lockWindowUpdateHwnd = hwnd;
    return true;
}

/** True if hwnd is the locked window or a descendant of it. */
export function isWindowUpdateLocked(hwnd: number): boolean {
    if (!lockWindowUpdateHwnd) return false;
    let cur = hwnd >>> 0;
    while (cur) {
        if (cur === lockWindowUpdateHwnd) return true;
        const w = windows.get(cur);
        cur = w?.parent ?? 0;
    }
    return false;
}

/** Sum parent chain offsets — canvas/screen space origin for a window. */
export function getAbsoluteWindowPosition(win: WindowInfo): { x: number; y: number } {
    const WS_CHILD = 0x40000000;
    let x = win.x;
    let y = win.y;
    // Only a WS_CHILD window's (x,y) is relative to its parent's CLIENT area — so accumulate
    // parent origins while walking up the child chain. A top-level window (WS_POPUP/overlapped,
    // including a modal #32770 whose `parent` is its OWNER, not a positional parent) already
    // stores SCREEN coordinates, so stop the instant we reach one. Blindly adding the owner's
    // origin onto a DS_CENTER-centered popup pushed launcher dialogs off-screen to the
    // bottom-right (Airfix Dogfighter setup: 372,298 + owner 440,361 = 812,659, clipped).
    //
    // Cycle guard: the window tree is a DAG in real Win32, so any cycle (a parent handle that
    // resolves back into the chain — see the desktop-handle collision fixed in window-manager.ts)
    // is our bug; without the guard it spins the worker forever (GetWindowRect → here → ∞).
    // Built lazily: a top-level window never enters the loop, and GetWindowRect calls this
    // per frame, so the common case must not allocate.
    let visited: Set<number> | null = null;
    let cur: WindowInfo | undefined = win;
    while (cur && (cur.style & WS_CHILD) !== 0 && cur.parent) {
        if (visited === null) visited = new Set<number>([win.handle]);
        if (visited.has(cur.parent)) break;
        visited.add(cur.parent);
        const parent = windows.get(cur.parent);
        if (!parent) break;
        x += parent.x;
        y += parent.y;
        cur = parent;
    }
    return { x, y };
}

/**
 * Screen-space intersection of the client rects of a window's WS_CHILD ANCESTORS —
 * the clip Win32 applies to a child window's pixels (a child never draws outside its
 * parent's client area, and a nested child is clipped by every ancestor in turn).
 * null when the window has no child ancestor, i.e. it is top-level and unclipped.
 *
 * Deliberately excludes the window's OWN rect: our DLU→px conversion is approximate,
 * so a template-laid-out control can come out a couple of pixels past its own
 * dialog's edge, and clipping to self would erase content real Windows shows (the
 * same reason paintDialogBackground fills the rect ∪ children union).
 */
export function getAncestorClipRect(
    win: WindowInfo,
): { x: number; y: number; w: number; h: number } | null {
    const WS_CHILD = 0x40000000;
    let clip: { x: number; y: number; w: number; h: number } | null = null;
    const visited = new Set<number>([win.handle]);
    let cur: WindowInfo | undefined = win;
    while (cur && (cur.style & WS_CHILD) !== 0 && cur.parent && !visited.has(cur.parent)) {
        visited.add(cur.parent);
        const parent = windows.get(cur.parent);
        if (!parent) break;
        const origin = getAbsoluteWindowPosition(parent);
        const rect = { x: origin.x, y: origin.y, w: parent.width, h: parent.height };
        if (!clip) {
            clip = rect;
        } else {
            const x = Math.max(clip.x, rect.x);
            const y = Math.max(clip.y, rect.y);
            clip = {
                x, y,
                w: Math.min(clip.x + clip.w, rect.x + rect.w) - x,
                h: Math.min(clip.y + clip.h, rect.y + rect.h) - y,
            };
        }
        cur = parent;
    }
    return clip;
}

/**
 * Screen rects of the visible descendant WINDOWS that must be punched out of `hwnd`'s
 * blit to the flat overlay. TWO different concerns share this one list; they are gated
 * separately below because only the first is GDI's:
 *
 *  1. GDI CLIPPING. Win32 removes the children's rectangles from a window's DC only when
 *     the window has WS_CLIPCHILDREN. WITHOUT that style the parent legitimately paints
 *     the ground under its children and the children repaint on top afterwards — which is
 *     how a child whose class brush is NULL (or whose WM_ERASEBKGND paints nothing) shows
 *     the PARENT's face rather than whatever was on screen before.
 *
 *  2. OVERLAY COMPOSITE ORDERING. Our overlay is one flat canvas with no per-window pixel
 *     ownership, so the parent's blit physically destroys a child's pixels. That is
 *     recoverable only for children someone repaints right after the blit; for the rest
 *     (a hosted child dialog, a video surface) the pixels are simply gone and nothing
 *     brings them back. Those stay excluded whatever the parent's style says — this is
 *     OUR limitation, not GDI's clip.
 *
 * `opts.repaintedAfterFlush` is how a caller declares which DIRECT children it restamps
 * once its blit has landed (the EndPaint guest-paint chain); with no predicate every
 * child is excluded, which is the right answer for a caller that restamps nothing and
 * for the pure coverage query below.
 *
 * System controls are deliberately NOT excluded under either concern: those we draw ON
 * TOP of the parent's background, so the background must reach under them — a Static
 * with a transparent background shows the dialog face through it.
 */
export interface ChildExclusionOptions {
    /** Direct children the caller repaints on top immediately after its blit lands. */
    repaintedAfterFlush?: (child: WindowInfo) => boolean;
}

export function getChildWindowExclusions(
    hwnd: number,
    opts?: ChildExclusionOptions,
): { x: number; y: number; w: number; h: number }[] {
    const WS_CLIPCHILDREN = 0x02000000;
    const out: { x: number; y: number; w: number; h: number }[] = [];
    const gdiClipsChildren = ((windows.get(hwnd)?.style ?? 0) & WS_CLIPCHILDREN) !== 0;
    const visited = new Set<number>([hwnd]);
    // DESCENDANTS, not just children: a system control owns no pixels of its own (we
    // draw it), so a paint may reach through one — but the guest-owned windows nested
    // BELOW it are still theirs. A page dialog hosted in a placeholder Static is a
    // grandchild of the frame, and a children-only walk lets the frame's flush erase it.
    const walk = (parentHwnd: number): void => {
        const parent = windows.get(parentHwnd);
        if (!parent?.children.length) return;
        for (const childHwnd of parent.children) {
            if (visited.has(childHwnd)) continue;
            visited.add(childHwnd);
            const child = windows.get(childHwnd);
            if (!child || !child.visible) continue;
            if (child.isSystemControl) { walk(childHwnd); continue; }
            if (child.width <= 0 || child.height <= 0) continue;
            // Concern 1 + 2 together: drop the hole only when GDI would not have clipped
            // this child out AND the caller restamps it. Restricted to DIRECT children
            // because that is the reach of the restamp chain, and refused when the child
            // hosts guest-owned windows of its OWN — repainting the child does not bring
            // those back, so the blit would still destroy pixels for good.
            if (!gdiClipsChildren && parentHwnd === hwnd
                && opts?.repaintedAfterFlush?.(child)
                && getChildWindowExclusions(childHwnd).length === 0) {
                continue;
            }
            const origin = getAbsoluteWindowPosition(child);
            let rect = { x: origin.x, y: origin.y, w: child.width, h: child.height };
            // Exclude only the pixels the child can ACTUALLY paint: its own paint is clipped
            // to its ancestors' client areas (getAncestorClipRect), and a page template is
            // routinely taller than the placeholder hosting it. Holing out the full rect left
            // the un-paintable remainder showing whatever was under it — the grey dialog face
            // in a band below the page.
            const clip = getAncestorClipRect(child);
            if (clip) {
                const x0 = Math.max(rect.x, clip.x);
                const y0 = Math.max(rect.y, clip.y);
                const x1 = Math.min(rect.x + rect.w, clip.x + clip.w);
                const y1 = Math.min(rect.y + rect.h, clip.y + clip.h);
                if (x1 <= x0 || y1 <= y0) continue;
                rect = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
            }
            // No descent past a guest-owned window: it owns everything inside its rect.
            out.push(rect);
        }
    };
    walk(hwnd);
    return out;
}

/**
 * Screen rects of the siblings ABOVE `child` in Z-order that own their own pixels.
 *
 * This is WS_CLIPSIBLINGS on a flat overlay. A system control's chrome covers its
 * whole client, and Win32 clips that paint against the siblings in front of it —
 * a property page sits INSIDE its tab control's rect and is a sibling above it, so
 * without this the tab's next repaint erases the page and nothing asks for it back.
 * children[0] is topmost, so "above" is every sibling before this one.
 */
export function getHigherZSiblingRects(
    child: WindowInfo,
): { x: number; y: number; w: number; h: number }[] {
    if (child.parent === undefined) return [];
    const parent = windows.get(child.parent);
    if (!parent) return [];
    const idx = parent.children.indexOf(child.handle);
    if (idx <= 0) return [];
    const out: { x: number; y: number; w: number; h: number }[] = [];
    for (let i = 0; i < idx; i++) {
        const sibling = windows.get(parent.children[i]!);
        // Only a guest-owned window owns pixels a control must not overwrite; another
        // system control is chrome we draw ourselves, in this same pass.
        if (!sibling || sibling.isSystemControl || !isEffectivelyVisible(sibling)) continue;
        if (sibling.width <= 0 || sibling.height <= 0) continue;
        const origin = getAbsoluteWindowPosition(sibling);
        out.push({ x: origin.x, y: origin.y, w: sibling.width, h: sibling.height });
    }
    return out;
}

/** True when a guest-owned child HWND covers the parent's client rect inside `inset`. */
export function isCoveredByGuestChild(hwnd: number, inset = 0): boolean {
    const window = windows.get(hwnd);
    if (!window || window.width <= 0 || window.height <= 0) return false;
    const origin = getAbsoluteWindowPosition(window);
    const left = origin.x + inset;
    const top = origin.y + inset;
    const right = origin.x + window.width - inset;
    const bottom = origin.y + window.height - inset;
    return getChildWindowExclusions(hwnd).some(rect =>
        rect.x <= left && rect.y <= top
        && rect.x + rect.w >= right && rect.y + rect.h >= bottom);
}

/** True when a guest-owned child HWND covers the entire client rectangle. */
export function isFullyCoveredByGuestChild(hwnd: number): boolean {
    return isCoveredByGuestChild(hwnd, 0);
}

/**
 * Win32 IsWindowVisible: a window is on screen only if it AND every WS_CHILD ancestor
 * carry WS_VISIBLE. Hiding a parent does NOT clear the children's bit — Windows just
 * stops drawing them — so a painter that consults only `win.visible` happily draws the
 * children of a hidden page. On the flat overlay that resurrects a page that was switched
 * away, which is why erasing a hidden window's pixels was unsafe without this.
 */
export function isEffectivelyVisible(win: WindowInfo | undefined): boolean {
    const WS_CHILD = 0x40000000;
    let cur = win;
    const visited = new Set<number>();
    while (cur) {
        if (!cur.visible) return false;
        if ((cur.style & WS_CHILD) === 0 || cur.parent === undefined) return true;
        if (visited.has(cur.parent)) return true; // cycle guard
        visited.add(cur.parent);
        cur = windows.get(cur.parent);
    }
    return true;
}

// @participant(user32)
export let cursorDisplayCount = 0;

/** Screen-space cursor bounds; right/bottom are EXCLUSIVE (Win32 RECT). */
export interface CursorClipRect {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

// Cursor confinement (ClipCursor). null = unconfined. The rect is the whole of the
// state: the pointer is genuinely clamped to it (see clampToCursorClip), so
// confinement needs nothing from the host transport.
// @participant(user32)
let cursorClipRect: CursorClipRect | null = null;

/** Bounds the clip rect itself is confined to (wineserver set_clip_rectangle clamps
 *  the requested rect to the virtual screen). */
export function getVirtualScreenRect(): CursorClipRect {
    return { left: 0, top: 0, right: virtualScreenWidth(), bottom: virtualScreenHeight() };
}

/** The virtual screen's width; it starts at (0,0). Builds nothing, for per-frame checks. */
export function virtualScreenWidth(): number {
    const sys = System.getInstance();
    return sys.emulatedDisplayMode?.width || sys.ddrawContext?.display?.width || EmulatorConfig.getInstance().screenResolution.width;
}

/** The virtual screen's height; it starts at (0,0). Builds nothing, for per-frame checks. */
export function virtualScreenHeight(): number {
    const sys = System.getInstance();
    return sys.emulatedDisplayMode?.height || sys.ddrawContext?.display?.height || EmulatorConfig.getInstance().screenResolution.height;
}

export function setCursorClipRect(rect: CursorClipRect | null): void {
    cursorClipRect = rect;
    // A clip covering the whole virtual screen confines nothing — wineserver's
    // is_cursor_clipped() is exactly `clip_rect != virtual_screen_rect`, and win32u
    // tells the driver to RELEASE its grab for such a rect ("we are clipping if the
    // clip rectangle is smaller than the screen"). Every app that pins the pointer to
    // its own fullscreen window therefore keeps the plain absolute host transport.
    const screen = getVirtualScreenRect();
    const confining = rect !== null && (rect.left > screen.left || rect.top > screen.top
        || rect.right < screen.right || rect.bottom < screen.bottom);
    setPointerClipped(confining ? rect : null);
}

export function getCursorClipRect(): CursorClipRect | null {
    return cursorClipRect;
}

/**
 * The foreground input queue switched, so the clip goes. ClipCursor's docs call the
 * cursor a shared resource, and Windows drops the clip when the foreground moves to
 * another thread's queue (wineserver set_foreground_input does the same with
 * SET_CURSOR_NOCLIP). The clip is ONE global rect, so the process that set it is not
 * consulted and does not keep it; afterwards GetClipCursor answers with the screen
 * rectangle, as its documentation says it does when the cursor is not confined.
 */
export function releaseCursorClipOnForegroundSwitch(): void {
    if (cursorClipRect === null) return;
    setCursorClipRect(null);
    Logger.verbose(LogCategory.USER32, 'ClipCursor released: foreground queue switched');
}

export function isCursorClipped(): boolean {
    return cursorClipRect !== null;
}

/**
 * Confine a screen point to the clip rect. Right/bottom are exclusive, so the
 * pointer bounds to right-1/bottom-1 (RECT semantics per the Win32 docs; wineserver
 * update_desktop_cursor_pos does the same max/min).
 */
export function clampToCursorClip(x: number, y: number): { x: number; y: number } {
    const clip = cursorClipRect;
    if (!clip) return { x, y };
    return {
        x: Math.max(Math.min(x, clip.right - 1), clip.left),
        y: Math.max(Math.min(y, clip.bottom - 1), clip.top),
    };
}

export function setCapture(hwnd: number): number {
    return System.getInstance().windowManager.setCapture(hwnd);
}

export function getCapture(): number {
    return System.getInstance().windowManager.getCaptureHwnd();
}

export function releaseCapture(): number {
    return System.getInstance().windowManager.releaseCapture();
}

// Clipboard storage
// Stores HGLOBAL-like handles by clipboard format (CF_* constants).
// Button check states for CheckDlgButton / IsDlgButtonChecked
// @participant(user32)
export const buttonCheckStates: Map<number, number> = new Map();

// Combobox / Listbox item storage per control HWND
export interface ListControlItem {
    text: string;
    data: number;  // CB_SETITEMDATA / LB_SETITEMDATA
}
export interface ListControlState {
    items: ListControlItem[];
    selectedIndex: number;  // -1 = no selection
    /**
     * Keyboard-focus item (LB_GETCARETINDEX / iSelBase). A single-select
     * list normally moves this together with selectedIndex, but Win32 keeps
     * it as distinct state after the selection is cleared.
     */
    caretIndex: number;
    /** First visible item (listbox scrolling, LB_SETTOPINDEX). */
    topIndex: number;
    /** Combobox dropdown is open (painted + hit-tested over the dialog). */
    dropdownOpen?: boolean;
    /** CB_SETITEMHEIGHT / LB_SETITEMHEIGHT override; unset = font-derived. */
    itemHeight?: number;
}
// @participant(user32)
export const listControlStates: Map<number, ListControlState> = new Map();

export function getOrCreateListState(hwnd: number): ListControlState {
    let state = listControlStates.get(hwnd);
    if (!state) {
        state = { items: [], selectedIndex: -1, caretIndex: 0, topIndex: 0 };
        listControlStates.set(hwnd, state);
    }
    return state;
}

// Trackbar (msctls_trackbar32) state per control HWND
export interface TrackbarState {
    min: number;
    max: number;
    pos: number;
    lineSize: number;
    pageSize: number;
    ticFreq: number;
}
// @participant(user32)
export const trackbarStates: Map<number, TrackbarState> = new Map();

export function getOrCreateTrackbarState(hwnd: number): TrackbarState {
    let state = trackbarStates.get(hwnd);
    if (!state) {
        state = { min: 0, max: 100, pos: 0, lineSize: 1, pageSize: 20, ticFreq: 1 };
        trackbarStates.set(hwnd, state);
    }
    return state;
}

// Static control bitmap associations (hwnd → hBitmap handle for SS_BITMAP / STM_SETIMAGE)
// @participant(user32)
export const controlImageHandles: Map<number, number> = new Map();

// @participant(user32)
export const clipboardDataByFormat: Map<number, number> = new Map();
// @participant(user32)
export let clipboardOpenOwner: number | null = null;

export function getCursorDisplayCount(): number {
    return cursorDisplayCount;
}

// Current cursor handle (SetCursor). A NULL cursor hides the pointer over the
// window regardless of the ShowCursor display count — SDL2 hides its cursor
// this way (WIN_ShowCursor → SetCursor(NULL)), never touching ShowCursor.
// A thread starts with the arrow installed. Held as a sentinel and resolved on
// first read because the resource provider does not exist at module init; a raw
// placeholder handle would resolve to no user object, and the host would be asked
// to show a cursor it has no image for.
const DEFAULT_CURSOR = -1;
// @participant(user32)
let currentCursorHandle = DEFAULT_CURSOR;

function resolveCursorHandle(handle: number): number {
    if (handle === DEFAULT_CURSOR) return getSystemCursorHandle(IDC_ARROW);
    // A handle whose object is gone (the guest destroyed it, or it outlived a reset of the
    // user-object table) cannot be what Windows still shows: a destroyed cursor never stays
    // current. Fall back to the arrow so "visible" always comes with a shape to draw.
    // A provider that cannot answer at all is NOT evidence of destruction — collapsing
    // every handle to the arrow there would make SetCursor/GetCursor report the wrong one.
    const provider = System.getInstance().resourceProvider;
    if (handle !== 0 && provider.getUserObject && !provider.getUserObject(handle)) {
        return getSystemCursorHandle(IDC_ARROW);
    }
    return handle;
}

export function setCurrentCursorHandle(hCursor: number): number {
    const prev = currentCursorHandle;
    currentCursorHandle = hCursor >>> 0;
    return resolveCursorHandle(prev);
}

export function getCurrentCursorHandle(): number {
    return resolveCursorHandle(currentCursorHandle);
}

/** Effective host-cursor visibility: display count ≥ 0 AND a non-NULL cursor set. */
export function isGuestCursorVisible(): boolean {
    return cursorDisplayCount >= 0 && currentCursorHandle !== 0;
}

// Last cursor user object forwarded to the host — identity dedup (handles are
// pool-reused, so dedup by handle value would go stale; see the ddraw
// GetAttachedSurface cache for the same failure mode).
// @transient(identity of the cursor image last sent to the host; cleared on restore)
let lastForwardedCursorImageObj: unknown = null;

/**
 * Single sync point for the guest pointer → host: pushes the visibility FACTS into
 * core/pointer-policy (which owns whether a pointer is drawn at all) and forwards the
 * installed shape. Real Windows draws whatever image SetCursor installed whenever the
 * cursor is visible — a game that renders its own pointer hides the system one first
 * (SetCursor(NULL) or ShowCursor to a negative count), so a visible custom cursor means
 * the HOST renders its image. Every cursor-state mutator (SetCursor, ShowCursor, the D3D
 * device cursor) must end here — do not re-derive visibility at call sites. The count and
 * the handle are the GUEST's, so nothing else may write them to get a pointer it wants:
 * Windows does not re-show the cursor because a dialog appeared, and a host-side override
 * belongs in core/pointer-policy, layered on top of these facts.
 */
export function syncHostCursorToGuestState(): void {
    const sys = System.getInstance();
    // The D3D device cursor is composited by the runtime over the frame, independent
    // of the Win32 pointer: an app that enables it hides the Win32 one and still
    // expects a pointer, so while it is on it IS the pointer.
    const deviceCursor = getActiveDeviceCursor();
    setPointerVisibilityFacts(isGuestCursorVisible(), getActiveDeviceCursorKind());
    if (deviceCursor) {
        if (lastForwardedCursorImageObj !== deviceCursor) {
            lastForwardedCursorImageObj = deviceCursor;
            sys.requestHostCursorImage(deviceCursor);
        }
        return;
    }
    const obj = sys.resourceProvider.getUserObject?.(getCurrentCursorHandle());
    const image = (obj?.type === 'CURSOR'
        && obj.pixels instanceof Uint8Array
        && obj.width > 0 && obj.height > 0
        && obj.pixels.length >= obj.width * obj.height * 4)
        ? obj : null;
    if (lastForwardedCursorImageObj === image) return;
    lastForwardedCursorImageObj = image;
    sys.requestHostCursorImage(image ? {
        width: image.width,
        height: image.height,
        pixels: image.pixels,
        hotspotX: image.xHotspot ?? 0,
        hotspotY: image.yHotspot ?? 0,
    } : null);
}

/**
 * SetCursor semantics shared by user32 SetCursor and DefWindowProc WM_SETCURSOR:
 * install the handle and sync the host pointer. Returns the previous handle.
 */
export function installCursorAndUpdateHostVisibility(hCursor: number): number {
    const prev = setCurrentCursorHandle(hCursor);
    syncHostCursorToGuestState();
    return prev;
}

// RECENTRE detection — the faithful "this app steers by motion" signal. A
// relative-mouse emulator consumes motion by warping the pointer back to a FIXED
// target: recentre, let the pointer drift off, recentre again (AGS mouse-speed,
// UE warpers). The MECHANISM is the signal, not the call rate — an app that
// mirrors its own pointer position warps just as often and means nothing. So a
// warp counts only when it (a) displaces the pointer at all, (b) targets the same
// spot as the previous warp, and (c) had drift away from that spot to consume.
// One-shot warps (dialog snap-to-default, level-start centring) never chain.
const RECENTRE_BURST_COUNT = 3;
const RECENTRE_WINDOW_MS = 1500;
/** A recentre target is fixed; a few px of slack covers odd/rounded client rects. */
const RECENTRE_TOLERANCE_PX = 4;
// A recentring app pauses whenever it is not steering (menu, cutscene, loading) and
// resumes in the same mode, so the claim outlives a long gap.
const RECENTRE_RELEASE_MS = 10000;
// @transient(host pointer-warp heuristic)
let recentreTimes: number[] = [];
// @transient(host pointer-warp heuristic)
let lastWarpTarget: { x: number; y: number } | null = null;
// @transient(host pointer-warp heuristic)
let warpModeActive = false;
// @transient(host pointer-warp heuristic)
let warpReleaseTimer: ReturnType<typeof setTimeout> | null = null;

function nearTarget(ax: number, ay: number, bx: number, by: number): boolean {
    return Math.abs(ax - bx) <= RECENTRE_TOLERANCE_PX && Math.abs(ay - by) <= RECENTRE_TOLERANCE_PX;
}

function noteCursorRecentre(fromX: number, fromY: number, toX: number, toY: number): void {
    const prev = lastWarpTarget;
    lastWarpTarget = { x: toX, y: toY };
    // A moving target is a pointer FOLLOWER (or an unrelated one-shot), not a recentre —
    // whatever run was in progress is over.
    if (!prev || !nearTarget(toX, toY, prev.x, prev.y)) {
        recentreTimes.length = 0;
        return;
    }
    // Same target, but nothing drifted off it since the last warp: no motion was
    // consumed, so this is evidence neither way. Engines re-assert the centre several
    // times per poll; wiping the run on those would keep the count pinned at one.
    if (nearTarget(fromX, fromY, prev.x, prev.y)) return;
    const now = Date.now();
    recentreTimes.push(now);
    while (recentreTimes.length > 0 && now - recentreTimes[0] >= RECENTRE_WINDOW_MS) recentreTimes.shift();
    if (!warpModeActive && recentreTimes.length >= RECENTRE_BURST_COUNT) {
        warpModeActive = true;
        setPointerWarping(true);
    }
    if (warpReleaseTimer) clearTimeout(warpReleaseTimer);
    warpReleaseTimer = setTimeout(() => {
        warpReleaseTimer = null;
        if (warpModeActive) {
            warpModeActive = false;
            setPointerWarping(false);
        }
    }, RECENTRE_RELEASE_MS);
}

/**
 * Single sink for a guest-driven pointer warp: moves the pointer (confined, and
 * generating the mouse move the system generates), tells the host, and feeds the
 * recentre detector. Shared by user32 SetCursorPos and
 * IDirect3DDevice9::SetCursorPosition — both move the one real pointer on Windows
 * (wined3d's cursor-position path calls SetCursorPos for a hardware cursor, which
 * is the cursor kind D3DCAPS9.CursorCaps advertises).
 *
 * A warp onto the pointer's own position still generates its mouse event (that
 * happens inside moveCursorTo — Windows raises the moved flag without comparing
 * positions), but it moves no pointer, so it earns no host round-trip and counts as
 * no evidence. Those are the parts wined3d and NtUserSetCursorPos gate on position:
 * wined3d_device_set_cursor_position returns before SetCursorPos when x/y already
 * equal GetCursorPos, and NtUserSetCursorPos drives pSetCursorPos only when
 * prev != new.
 */
export function warpGuestCursorTo(x: number, y: number): void {
    const inputManager = System.getInstance().inputManager;
    const from = inputManager.getMouseState();
    if (!inputManager.moveCursorTo(x, y)) return;
    const to = inputManager.getMouseState();
    self.postMessage({ type: "set_cursor_pos", x: to.x, y: to.y });
    noteCursorRecentre(from.x, from.y, to.x, to.y);
}

/**
 * ShowCursor's counter is a plain running total, and the value it returns is the
 * app's own bookkeeping (ShowCursor docs: an internal display counter incremented or
 * decremented, returned as-is; the cursor shows only while it is >= 0). Clamping it makes a matched
 * ShowCursor(FALSE)/ShowCursor(TRUE) pair from a doubly-nested caller re-show a
 * pointer the outer level still wants hidden, and hands the guest a level it
 * never reached.
 */
export function updateCursorDisplayCount(delta: number): number {
    cursorDisplayCount += delta;
    return cursorDisplayCount;
}

export function isClipboardOpen(): boolean {
    return clipboardOpenOwner !== null;
}

export function openClipboard(owner: number): boolean {
    if (clipboardOpenOwner !== null) return false;
    clipboardOpenOwner = owner >>> 0;
    return true;
}

export function closeClipboard(): boolean {
    if (clipboardOpenOwner === null) return false;
    clipboardOpenOwner = null;
    return true;
}

/** GetClipboardSequenceNumber: bumped by every content change, whoever makes it. */
// @participant(user32)
let clipboardSequence = 1;

export function getClipboardSequenceNumber(): number {
    return clipboardSequence;
}

export function emptyClipboard(): void {
    clipboardDataByFormat.clear();
    clipboardSequence = (clipboardSequence + 1) >>> 0;
}

export function setClipboardFormatData(format: number, hData: number): void {
    clipboardDataByFormat.set(format, hData);
    clipboardSequence = (clipboardSequence + 1) >>> 0;
}

/** The double-click interval (SetDoubleClickTime / SPI_SETDOUBLECLICKTIME) that both
 *  GetDoubleClickTime answers and the WM_*BUTTONDBLCLK synthesizer applies. */
const DEFAULT_DOUBLE_CLICK_MS = 500;
const MAX_DOUBLE_CLICK_MS = 5000;
// @participant(user32)
let doubleClickTimeMs = DEFAULT_DOUBLE_CLICK_MS;

export function getDoubleClickTimeMs(): number {
    return doubleClickTimeMs;
}

/** 0 selects the 500 ms default and anything above 5000 is stored as 5000 (documented). */
export function setDoubleClickTimeMs(ms: number): void {
    const value = ms >>> 0;
    doubleClickTimeMs = value === 0 ? DEFAULT_DOUBLE_CLICK_MS : Math.min(value, MAX_DOUBLE_CLICK_MS);
}

export function resetUser32SharedState(): void {
    windows.clear();
    cursorDisplayCount = 0;
    cursorClipRect = null;
    currentCursorHandle = DEFAULT_CURSOR;
    lastForwardedCursorImageObj = null;
    recentreTimes = [];
    lastWarpTarget = null;
    warpModeActive = false;
    if (warpReleaseTimer) { clearTimeout(warpReleaseTimer); warpReleaseTimer = null; }
    resetPointerPolicy();
    buttonCheckStates.clear();
    listControlStates.clear();
    trackbarStates.clear();
    controlImageHandles.clear();
    clipboardDataByFormat.clear();
    clipboardOpenOwner = null;
    doubleClickTimeMs = DEFAULT_DOUBLE_CLICK_MS;
    Logger.log(LogCategory.USER32, 'User32 shared state reset');
}

/** Hit-test view of a window for the WindowManager — user32 owns both facts. */
export function getWindowHitTestState(hwnd: number): { visible: boolean; disabled: boolean } | undefined {
    const win = windows.get(hwnd);
    if (!win) return undefined;
    return { visible: !!win.visible, disabled: (win.style & 0x08000000 /* WS_DISABLED */) !== 0 };
}

export const WINDOW_INFO_FIELDS = {
    handle: 'save', classId: 'save', title: 'save', style: 'save', exStyle: 'save', x: 'save', y: 'save',
    width: 'save', height: 'save', parent: 'save', children: 'save', visible: 'save', wndProc: 'save',
    userData: 'save', createParam: 'save', cbWndExtra: 'save', extraBytes: 'save', hMenu: 'save', controlId: 'save',
    isSystemControl: 'save', systemControlClass: 'save', externalPaintManaged: 'save', lastActivePopupHwnd: 'save',
    nativeClassName: 'save', fontHandle: 'save', touchWindowFlags: 'save', dialogDefaultId: 'save',
    dialogBaseUnitX: 'save', dialogBaseUnitY: 'save', guestCustomPaint: 'save', paintCycleRan: 'save',
    wndProcSubclassed: 'save', createSyncVisibleDelivered: 'save', sizeMovePending: 'save', createSyncActivationDelivered: 'save',
    activationDelivered: 'save', dialogInitInProgress: 'transient', createInProgress: 'transient',
    pendingDestroy: 'save', overlayOnFlipScreen: 'save', lastOverlayFillBounds: 'host',
    guestValidatedPaint: 'host',
} as const satisfies Record<keyof WindowInfo, FieldPolicy>;

export const LIST_CONTROL_FIELDS = {
    items: 'save', selectedIndex: 'save', caretIndex: 'save', topIndex: 'save', dropdownOpen: 'save', itemHeight: 'save',
} as const satisfies Record<keyof ListControlState, FieldPolicy>;

export const TRACKBAR_FIELDS = {
    min: 'save', max: 'save', pos: 'save', lineSize: 'save', pageSize: 'save', ticFreq: 'save',
} as const satisfies Record<keyof TrackbarState, FieldPolicy>;

export type SavedWindowInfo = ReturnType<typeof savedWindow>;

export interface User32WindowState {
    windows: SavedWindowInfo[];
    buttonCheckStates: Array<[number, number]>;
    listControlStates: Array<[number, ListControlState]>;
    trackbarStates: Array<[number, TrackbarState]>;
    controlImageHandles: Array<[number, number]>;
    clipboard: Array<[number, number]>;
    clipboardOpenOwner: number | null;
    clipboardSequence: number;
    cursorDisplayCount: number;
    cursorClipRect: CursorClipRect | null;
    currentCursorHandle: number;
    lockWindowUpdateHwnd: number;
    doubleClickTimeMs: number;
}

function savedWindow(w: WindowInfo) {
    const saved = pickDefined(w, WINDOW_INFO_FIELDS);
    return { ...saved, children: [...w.children], ...(w.extraBytes ? { extraBytes: w.extraBytes.slice() } : {}) };
}

function savedList(l: ListControlState): ListControlState {
    return { ...pickDefined(l, LIST_CONTROL_FIELDS), items: l.items.map(i => ({ text: i.text, data: i.data })) };
}

export function captureUser32Windows(): User32WindowState {
    for (const w of windows.values()) {
        if (w.createInProgress) throw new Error(`user32: window 0x${w.handle.toString(16)} is still being created`);
        if (w.dialogInitInProgress) throw new Error(`user32: dialog 0x${w.handle.toString(16)} is still in WM_INITDIALOG`);
    }
    return {
        windows: [...windows.values()].map(savedWindow),
        buttonCheckStates: [...buttonCheckStates],
        listControlStates: [...listControlStates].map(([h, l]) => [h, savedList(l)]),
        trackbarStates: [...trackbarStates].map(([h, t]) => [h, pickDefined(t, TRACKBAR_FIELDS)]),
        controlImageHandles: [...controlImageHandles],
        clipboard: [...clipboardDataByFormat],
        clipboardOpenOwner,
        clipboardSequence,
        cursorDisplayCount,
        cursorClipRect: cursorClipRect ? { ...cursorClipRect } : null,
        currentCursorHandle,
        lockWindowUpdateHwnd,
        doubleClickTimeMs,
    };
}

export function restoreUser32Windows(s: User32WindowState): void {
    windows.clear();
    for (const w of s.windows) windows.set(w.handle, { ...w, children: [...w.children], ...(w.extraBytes ? { extraBytes: w.extraBytes.slice() } : {}) });
    const refill = <K, V>(m: Map<K, V>, rows: Array<[K, V]>, copy: (v: V) => V) => {
        m.clear();
        for (const [k, v] of rows) m.set(k, copy(v));
    };
    refill(buttonCheckStates, s.buttonCheckStates, v => v);
    refill(listControlStates, s.listControlStates, savedList);
    refill(trackbarStates, s.trackbarStates, t => ({ ...t }));
    refill(controlImageHandles, s.controlImageHandles, v => v);
    refill(clipboardDataByFormat, s.clipboard, v => v);
    clipboardOpenOwner = s.clipboardOpenOwner;
    clipboardSequence = s.clipboardSequence;
    cursorDisplayCount = s.cursorDisplayCount;
    currentCursorHandle = s.currentCursorHandle;
    lockWindowUpdateHwnd = s.lockWindowUpdateHwnd;
    doubleClickTimeMs = s.doubleClickTimeMs;
    lastForwardedCursorImageObj = null;
    setCursorClipRect(s.cursorClipRect ? { ...s.cursorClipRect } : null);
    if (currentCursorHandle === DEFAULT_CURSOR) setPointerVisibilityFacts(isGuestCursorVisible(), getActiveDeviceCursorKind());
    else syncHostCursorToGuestState();
}
