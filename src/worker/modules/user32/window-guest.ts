/** How an i386 program's window procedures are called from inside an API call. */
import { Mem } from '../../core/memory/mem-accessor';
import { WAIT_FAILED } from '../../core/scheduler/types';
import { System } from '../../core/system';
import type { ThunkImplementation, ThunkResult, X86Context } from '../../core/thunking/thunk-dispatcher';
import { invokeShared } from '../../winapi/guest';
import { argumentsOf32 } from '../../winapi/guest32';
import { defaultProcedure } from '../../winapi/user32/default-procedure';
import type { Sending, SendingExport, SendingExports } from '../../winapi/user32/sending';
import { exchange, otherThread } from '../../winapi/user32/sent-messages';
import type { UserGuest } from '../../winapi/user32/user-guest';
import { defaultText } from '../../winapi/user32/window-text';
import { isWindowInitInProgress, postActivation, WM_ACTIVATE } from './activation-messages';
import { cancelDialog, isSentinelWndProc } from './dialog';
import { paintDeclinedDialog } from './dialog-paint';
import type { DirectThunkReturn } from './owner-draw';
import { windows, type WindowInfo } from './shared-state';
import { getDefDlgProcAddress, getDefWindowProcAddress, getDefWindowProcWAddress, isButtonWndProc } from './system-classes';
import { windowGuest32 } from './window-screen';

const WM_PAINT = 0x000F, WM_CLOSE = 0x0010, WM_SYSCOMMAND = 0x0112;
/** Extra words of a dialog. */
const DWLP_MSGRESULT = 0, DWLP_DLGPROC = 1;

/** The guest wndProc a synchronous message must run through; 0 when none does (the
 *  sentinel dialog proc, or a system control the program did not subclass). */
export function guestWndProcOf(hwnd: number): number {
    const win = windows.get(hwnd);
    if (!win?.wndProc || isSentinelWndProc(win.wndProc)) return 0;
    if (win.isSystemControl && !win.wndProcSubclassed) return 0;
    return win.wndProc;
}

type Entered = {
    suspended: true;
    callbackId: number;
    frameId: number;
    reusedFrame: boolean;
    directThunkReturn?: DirectThunkReturn;
} | { suspended: false };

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
    existingDirectReturn?: DirectThunkReturn,
): Entered {
    // Win32 does not re-enter WM_PAINT while WM_CREATE / WM_INITDIALOG is running.
    if (msg === WM_PAINT && isWindowInitInProgress(hWnd)) {
        return { suspended: false };
    }

    const wndProc = guestWndProcOf(hWnd);
    if (!wndProc) return { suspended: false };
    return enter(ctx, wndProc, [hWnd, msg, wParam, lParam], `${label}:sync0x${msg.toString(16)}`, label, stackCleanup,
        onComplete, existingFrameId, existingDirectReturn);
}

/** Calls code at `address` from inside the thunk of `ctx`, which stays suspended until `onComplete` gives a value. */
function enter(
    ctx: X86Context, address: number, args: number[], tag: string, label: string, stackCleanup: number,
    onComplete: (result: number) => number | null, existingFrameId?: number, existingDirectReturn?: DirectThunkReturn,
): Entered {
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
                entryEsp: ctx.esp >>> 0,
            };
            const nested = callbackManager.invokeCallback(
                address,
                args,
                0,
                undefined,
                false,
                tag,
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
        address,
        args,
        0,
        onComplete,
        false,
        tag,
        frameId,
    );
    if (first.callbackId === 0) return { suspended: false };
    return { suspended: true, callbackId: first.callbackId, frameId, reusedFrame };
}

/**
 * We call the dialog procedure of the program directly, unless the program has replaced the window
 * procedure. On Windows DefDlgProc calls it, and does the default itself when it answers FALSE.
 */
function isPlainDialog(window: WindowInfo): boolean {
    return window.nativeClassName === '#32770' && window.wndProc !== 0 && window.wndProc >>> 0 === (window.extraBytes?.[DWLP_DLGPROC] ?? 0) >>> 0;
}

/**
 * What GWLP_WNDPROC tells. A program that subclasses a dialog calls it for what it does not handle, and
 * the dialog procedure would do no default processing there.
 */
export function procedureOf(window: WindowInfo, wide: boolean): number {
    const own = window.wndProc >>> 0;
    if (isPlainDialog(window)) return getDefDlgProcAddress() || own;
    if (wide && window.isSystemControl && own !== 0 && own === getDefWindowProcAddress()) return getDefWindowProcWAddress() || own;
    return own;
}

export function subclass(window: WindowInfo, procedure: number): void {
    if (window.isSystemControl && procedure !== 0) {
        // Everything here knows the class procedure of a control by its A address.
        if (procedure === getDefWindowProcWAddress()
            || (window.systemControlClass === 'Button' && isButtonWndProc(procedure))) procedure = getDefWindowProcAddress();
        // With a procedure of the program the control paints itself, and gets WM_PAINT.
        window.wndProcSubclassed = procedure !== getDefWindowProcAddress();
    }
    window.wndProc = procedure;
}

/** The default of DefDlgProc for the messages that the shared code handles. */
export function dialogDefault(hwnd: number, message: number, wParam: number, lParam: number, wide = false): number | Sending {
    if (message === WM_CLOSE) {
        cancelDialog(hwnd);
        return 0;
    }
    if (message === WM_PAINT) {
        paintDeclinedDialog(hwnd);
        return 0;
    }
    return defaultText(windowGuest32, hwnd, message, wParam, lParam, wide) ?? defaultProcedure(windowGuest32, hwnd, message, wParam, lParam) ?? 0;
}

/** A WM_ACTIVATE that is still in the queue when the next one comes is taken back. */
export function post(hwnd: number, message: number, wParam: number, lParam: number): void {
    if (message === WM_ACTIVATE) postActivation(hwnd, wParam, lParam);
    else System.getInstance().windowManager.postMessage(hwnd, message, wParam, lParam);
}

interface Frame {
    id: number;
    /** The one that holds the conversation. */
    readonly thread: number;
    direct?: DirectThunkReturn;
    first?: { callbackId: number; reusedFrame: boolean };
}

const currentThread = (): number => System.getInstance().scheduler.getCurrentThreadId();

/** Runs `conversation` until a procedure of the program has to answer (null), or to its end: what `finish` makes of the result. */
function start(ctx: X86Context, conversation: Sending, label: string, stackCleanup: number, frame: Frame,
    finish: (result: number) => number | null): number | null {
    // The innermost one last: the default of a dialog can send messages of its own, and so can waiting for another thread.
    const running = [conversation];
    const entered = (sent: Entered): boolean => {
        if (!sent.suspended) return false;
        frame.first ??= sent;
        frame.id = sent.frameId;
        frame.direct = sent.directThunkReturn;
        return true;
    };
    const advance = (answer: number): number | null => {
        while (running.length > 0) {
            const step = running[running.length - 1]!.next(answer >>> 0);
            if (step.done) {
                running.pop();
                answer = step.value;
                continue;
            }
            if ('address' in step.value) {
                const { address, args } = step.value;
                if (entered(enter(ctx, address, args.map(Number), `${label}:call`, label, stackCleanup, advance, frame.id || undefined, frame.direct))) return null;
                answer = WAIT_FAILED;
                continue;
            }
            answer = 0;
            const { hwnd, message, wParam, lParam, notify, wide } = step.value, window = windows.get(hwnd);
            if (window === undefined) continue;
            if (notify && !runsHere(hwnd, frame.thread)) {
                post(hwnd, message, wParam, lParam);
                continue;
            }
            const other = otherThread(windowGuest32, hwnd, frame.thread);
            if (other !== 0) {
                running.push(exchange(windowGuest32, frame.thread, other, step.value));
                continue;
            }
            const words = isPlainDialog(window) ? window.extraBytes! : undefined;
            if (words) words[DWLP_MSGRESULT] = 0;
            if (entered(trySuspendForSyncWindowMessage(ctx, hwnd, message, wParam, lParam, label, stackCleanup, words === undefined ? advance : handled => {
                const answered = handled !== 0 ? words[DWLP_MSGRESULT]! : dialogDefault(hwnd, message, wParam, lParam, wide);
                if (typeof answered === 'number') return advance(answered);
                running.push(answered);
                return advance(0);
            }, frame.id || undefined, frame.direct))) return null;
        }
        return finish(answer);
    };
    return advance(0);
}

/**
 * Lets the window procedures answer what `conversation` sends. The thunk of the API function stays
 * suspended until the last of them has returned, and then goes on at `direct` if that is given.
 */
export function converse(ctx: X86Context, conversation: Sending, label: string, stackCleanup: number, direct?: DirectThunkReturn,
    finish: (result: number) => number | null = result => result): number | ThunkResult {
    const frame: Frame = { id: 0, thread: currentThread(), direct }, value = start(ctx, conversation, label, stackCleanup, frame, finish);
    return value !== null ? value : {
        value: 0,
        suspendedForCallback: true,
        callbackId: frame.first!.callbackId,
        stackCleanup,
        skipStackCheck: true,
        preserveCallbackReturnAddress: frame.first!.reusedFrame,
    };
}

/** As `converse`, for a call of `thread` that is suspended already under `frameId`. It stays so when `finish` answers null. */
export function converseInside(ctx: X86Context, conversation: Sending, label: string, frameId: number,
    finish: (result: number) => number | null, thread = currentThread()): number | null {
    return start(ctx, conversation, label, 0, { id: frameId, thread }, finish);
}

export function* one(hwnd: number, message: number, wParam: number, lParam: number): Sending {
    return yield { hwnd, message, wParam, lParam };
}

/** SendMessage and DispatchMessage of what a dialog that answers FALSE leaves to DefDlgProc. Undefined for anything else. */
export function sendToPlainDialog(ctx: X86Context, window: WindowInfo, message: number, wParam: number, lParam: number,
    label: string, stackCleanup: number): number | ThunkResult | undefined {
    if ((message !== WM_CLOSE && message !== WM_SYSCOMMAND && message !== WM_PAINT) || !isPlainDialog(window)) return undefined;
    // The procedure still gets a WM_PAINT that it dispatches during WM_INITDIALOG.
    if (message === WM_PAINT && isWindowInitInProgress(window.handle)) return undefined;
    return converse(ctx, one(window.handle, message, wParam, lParam), label, stackCleanup);
}

/** A message for a control of ours goes through the queue too: DispatchMessage runs its behaviour. */
function runsHere(hwnd: number, thread: number): boolean {
    const owner = System.getInstance().windowManager.getWindowOwnerThread(hwnd);
    return (!owner || owner === thread) && guestWndProcOf(hwnd) !== 0;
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
