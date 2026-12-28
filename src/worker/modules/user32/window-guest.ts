/** How an i386 program's window procedures are called from inside an API call. */
import { Mem } from '../../core/memory/mem-accessor';
import { System } from '../../core/system';
import type { ThunkImplementation, ThunkResult, X86Context } from '../../core/thunking/thunk-dispatcher';
import { invokeShared } from '../../winapi/guest';
import { argumentsOf32 } from '../../winapi/guest32';
import type { Sending, SendingExport, SendingExports } from '../../winapi/user32/sending';
import type { UserGuest } from '../../winapi/user32/user-guest';
import { isWindowInitInProgress, postActivation, WM_ACTIVATE } from './activation-messages';
import { isSentinelWndProc } from './dialog';
import type { DirectThunkReturn } from './owner-draw';
import { windows } from './shared-state';

const WM_PAINT = 0x000F;

/** The guest wndProc a synchronous message must run through; 0 when none does (the
 *  sentinel dialog proc, or a system control the program did not subclass). */
export function guestWndProcOf(hwnd: number): number {
    const win = windows.get(hwnd);
    if (!win?.wndProc || isSentinelWndProc(win.wndProc)) return 0;
    if (win.isSystemControl && !win.wndProcSubclassed) return 0;
    return win.wndProc;
}

export function trySuspendForSyncWindowMessage(
    ctx: X86Context,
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
    // Win32 does not re-enter WM_PAINT while WM_CREATE / WM_INITDIALOG is running.
    if (msg === WM_PAINT && isWindowInitInProgress(hWnd)) {
        return { suspended: false };
    }

    const wndProc = guestWndProcOf(hWnd);
    if (!wndProc) return { suspended: false };

    const system = System.getInstance();
    const callbackManager = system.process?.dispatcher?.callbackManager;
    if (!callbackManager) return { suspended: false };

    let frameId = existingFrameId ?? 0;
    let reusedFrame = !!existingFrameId;
    if (!frameId) {
        const thunkReturnAddr = existingDirectReturn?.returnAddr ?? Mem.readUint32(ctx.esp) ?? 0;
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

/**
 * Lets the window procedures answer what `conversation` sends. The thunk of the API function stays
 * suspended until the last of them has returned.
 */
export function converse(ctx: X86Context, conversation: Sending, label: string, stackCleanup: number): number | ThunkResult {
    let frameId = 0;
    let direct: DirectThunkReturn | undefined;
    let first: { callbackId: number; reusedFrame: boolean } | undefined;
    const advance = (answer: number): number | null => {
        for (;;) {
            const step = conversation.next(answer >>> 0);
            if (step.done) return step.value;
            answer = 0;
            const { hwnd, message, wParam, lParam, notify } = step.value;
            if (!windows.has(hwnd)) continue;
            if (notify && !runsHere(hwnd)) {
                if (message === WM_ACTIVATE) postActivation(hwnd, wParam, lParam);
                else System.getInstance().windowManager.postMessage(hwnd, message, wParam, lParam);
                continue;
            }
            const sent = trySuspendForSyncWindowMessage(
                ctx, hwnd, message, wParam, lParam, label, stackCleanup, advance, frameId || undefined, direct);
            if (!sent.suspended) continue;
            first ??= sent;
            frameId = sent.frameId;
            direct = sent.directThunkReturn;
            return null;
        }
    };
    const value = advance(0);
    return value !== null ? value : {
        value: 0,
        suspendedForCallback: true,
        callbackId: first!.callbackId,
        stackCleanup,
        skipStackCheck: true,
        preserveCallbackReturnAddress: first!.reusedFrame,
    };
}

/** A message for a control of ours goes through the queue too: DispatchMessage runs its behaviour. */
function runsHere(hwnd: number): boolean {
    const system = System.getInstance(), owner = system.windowManager.getWindowOwnerThread(hwnd);
    return (!owner || owner === system.scheduler.getCurrentThreadId()) && guestWndProcOf(hwnd) !== 0;
}

function bind<G extends UserGuest>(name: string, [signature, run]: SendingExport<G>, guest: G): ThunkImplementation {
    const { count, at, cleanup } = argumentsOf32(signature);
    return (ctx, _mem, args) => {
        const answer = invokeShared(run, guest, count, at, args);
        return typeof answer === 'number' ? answer : converse(ctx, answer, name, cleanup);
    };
}

/** Handlers of an i386 module for shared functions that send messages. */
export function sendingExports32<G extends UserGuest>(table: SendingExports<G>, guest: G): Record<string, ThunkImplementation> {
    return Object.fromEntries(Object.entries(table).map(([name, shared]) => [name, bind(name, shared, guest)]));
}
