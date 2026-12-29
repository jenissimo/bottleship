/** What moving, showing, hiding and destroying a window of an i386 program does to the flat overlay and everything else that we keep for it. */
import { hypercallDataManager } from '../../core/cpu/hypercall-data';
import { System } from '../../core/system';
import { resolveHleExportAddress } from '../../core/thunking/export-resolver';
import { refreshHostView } from '../../runtime/windowing/host-view-policy';
import type { Called } from '../../winapi/user32/sending';
import type { WindowGuest, WindowScreen } from '../../winapi/user32/user-guest';
import { UserGuest32 } from '../../winapi/user32/user-guest32';
import { clearMciWndState } from '../msvfw32-mciwnd';
import { clearAnimateState, isAnimateControlWindow, onAnimateShowWindow } from './animate-control';
import { resetControlInteractionState } from './control-interaction';
import { applyComboBoxClosedHeight } from './controls';
import { applyDefaultSetText } from './dialog-control-messages';
import { noteDialogOverlayCandidate } from './dialog-overlay';
import { eraseHiddenWindowPixels, repaintDialogAfterContentChange, repaintDialogOverlayIfVisible, requestGuestDialogPaint } from './dialog-paint';
import { hasPendingUpdate } from './paint-region';
import { finalizeWindowDestroy, hasSystemControlChildren, isEffectivelyVisible, killWindowTimers, type WindowInfo } from './shared-state';
import { syncWindowDCsToGeometry } from './window-dc-geometry';
import { guestWndProcOf, post, procedureOf, subclass } from './window-guest';

const WM_PAINT = 0x000F;
const WS_CHILD = 0x40000000;

/** A window that has just appeared always gets WM_PAINT: its procedure may replace the face that we have drawn for it. */
function paintAppeared(window: WindowInfo): void {
    if (window.isSystemControl && window.parent) repaintDialogAfterContentChange(window.parent);
    // CreateWindowEx asks for the first paint itself, after WM_CREATE.
    if (window.createInProgress) return;
    if (window.guestCustomPaint) requestGuestDialogPaint(window.handle);
    else System.getInstance().windowManager.postMessage(window.handle, WM_PAINT, 0, 0);
}

function paintChanged(window: WindowInfo): void {
    if (window.guestCustomPaint) requestGuestDialogPaint(window.handle);
    else if (window.nativeClassName === '#32770' || window.isSystemControl || hasSystemControlChildren(window)) {
        repaintDialogOverlayIfVisible(window.isSystemControl && window.parent ? window.parent : window.handle);
    } else System.getInstance().windowManager.postMessage(window.handle, WM_PAINT, 0, 0);
}

const screen: WindowScreen = {
    uncover: eraseHiddenWindowPixels,

    placed(window, { moved, resized, shown, hidden, redraw }) {
        // The class procedure of a combo box shrinks it to its closed height.
        if (resized) applyComboBoxClosedHeight(window);
        // The parent need not be a dialog: every window can hold controls of ours.
        if (redraw && window.isSystemControl && window.parent && (moved || resized)) repaintDialogAfterContentChange(window.parent);
        if (moved || resized) syncWindowDCsToGeometry(window.handle);
        if (shown && !window.parent && (window.style & WS_CHILD) === 0) {
            System.getInstance().notifyWindowTitle(window.title, 'ShowWindow', true);
        }
        if (redraw && isEffectivelyVisible(window)) noteDialogOverlayCandidate(window);
        if ((shown || hidden) && isAnimateControlWindow(window)) onAnimateShowWindow(window.handle, +shown);
    },

    paint(window, appears) {
        if (!isEffectivelyVisible(window)) return;
        if (appears) paintAppeared(window);
        else if (hasPendingUpdate(window.handle)) paintChanged(window);
    },

    rename: applyDefaultSetText,
    refresh: refreshHostView,
};

class WindowGuest32 extends UserGuest32 implements WindowGuest {
    readonly screen = screen;

    receives(hwnd: number): boolean { return guestWndProcOf(hwnd) !== 0; }
    procedureOf(window: WindowInfo, wide: boolean): number { return procedureOf(window, wide); }
    subclass(window: WindowInfo, procedure: number): void { subclass(window, procedure); }
    allocate(size: number): number { return System.getInstance().process?.memory.alloc(size, 'HEAP', 'rw') ?? 0; }
    release(address: number): void { System.getInstance().process?.memory.free(address); }
    post = post;

    retire({ handle, nativeClassName }: WindowInfo): void {
        killWindowTimers(handle);
        clearAnimateState(handle);
        clearMciWndState(handle);
        if (nativeClassName === '#32770') resetControlInteractionState();
    }

    forget(hwnd: number): void { finalizeWindowDestroy(hwnd); }

    pause(event: number, timeoutMs: number): Called {
        return { address: resolveHleExportAddress(System.getInstance().process?.dispatcher, 'kernel32', 'WaitForSingleObject'), args: [event, timeoutMs] };
    }

    interrupt(thread: number): void {
        const { scheduler, windowManager } = System.getInstance();
        // PeekMessage does not reach us while its flag says that there is nothing.
        hypercallDataManager.updateMessageQueueFlag(true);
        windowManager.interruptWait(thread);
        scheduler.wakeMessageWaiters(thread);
        scheduler.wakeEarlyFromIdleYield();
    }
}

// @transient(holds the call being answered, and only until it is answered)
export const windowGuest32 = new WindowGuest32();
