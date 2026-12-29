/**
 * Cross-module paint hooks, in a module with NO imports of its own.
 *
 * controls.ts and control-interaction.ts sit in import cycles with dialog-paint.ts, which
 * registers its hooks while its own module body runs — and that, depending on which side
 * a cycle is entered from, happens before the other module has evaluated a single
 * statement. A `let` living there is still in its temporal dead zone at that moment, so
 * the registration throws. A leaf module is evaluated before either of them and has
 * no such window.
 */

/** Re-stamps modal popups floating above a window whose controls were repainted. */
// @transient(wiring set at module init)
let ownedPopupRestamper: ((hwnd: number) => void) | null = null;

export function registerOwnedPopupRestamper(fn: (hwnd: number) => void): void {
    ownedPopupRestamper = fn;
}

export function restampOwnedPopups(parentHwnd: number): void {
    ownedPopupRestamper?.(parentHwnd);
}

/** Repaints a whole dialog, e.g. after a dropdown that covered its controls has closed. */
// @transient(wiring set at module init)
let fullDialogRepainter: ((dialogHwnd: number) => void) | null = null;

export function registerFullDialogRepainter(fn: (dialogHwnd: number) => void): void {
    fullDialogRepainter = fn;
}

export function invokeFullDialogRepaint(dialogHwnd: number): void {
    fullDialogRepainter?.(dialogHwnd);
}

/** Overlay repair after clearOverlayRect — routes guest-painted menus to WM_PAINT. */
// @transient(wiring set at module init)
let overlayRepairRepainter: ((dialogHwnd: number) => void) | null = null;

export function registerOverlayRepairRepainter(fn: (dialogHwnd: number) => void): void {
    overlayRepairRepainter = fn;
}

export function invokeOverlayRepairRepaint(dialogHwnd: number): void {
    overlayRepairRepainter?.(dialogHwnd);
}
