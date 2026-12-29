/** SendMessage and what belongs to it (Wine win32u/message.c). */
import { ERROR_INVALID_WINDOW_HANDLE, ERROR_TIMEOUT } from "../../core/thunking/thunk-errors";
import { windows } from "../../modules/user32/shared-state";
import { ansiAndWide, fail, type SharedExports } from "../guest";
import { defaultProcedure } from "./default-procedure";
import type { Patience, Sending, SendingExports, Sent } from "./sending";
import { deliver, handling, ISMEX, otherThread, reply, report, type Completion } from "./sent-messages";
import type { WindowGuest } from "./user-guest";
import { sendText, WM_GETTEXTLENGTH, WM_SETTEXT } from "./window-text";

const HWND_BROADCAST = 0xffff;
const SMTO = { BLOCK: 1, ABORTIFHUNG: 2, NOTIMEOUTIFNOTHUNG: 8, ERRORONEXIT: 0x20 } as const;
/** A thread that has taken no message for so long counts as hung. */
const HUNG_MS = 5000;

const joined = (low: number, high = 0): number => low + high * 2 ** 32;

function* one(sent: Sent): Sending {
    return yield sent;
}

/** `conversation` with the patience of its sender. */
function* patiently(conversation: Sending, patience: Patience): Sending {
    let step = conversation.next(0);
    while (!step.done) step = conversation.next(yield "address" in step.value ? step.value : { ...step.value, patience });
    return step.value;
}

/** What the window answers. For a window without a procedure of the program we do. */
function ask(guest: WindowGuest, sent: Sent): number | Sending {
    const { hwnd, message, wParam, lParam, upper, wide = false, patience } = sent;
    guest.upper = 0;
    if (message >= WM_SETTEXT && message <= WM_GETTEXTLENGTH) {
        const answer = sendText(guest, hwnd, message, wParam, joined(lParam, upper?.lParam), wide);
        return typeof answer === "number" || !patience ? answer : patiently(answer, patience);
    }
    return guest.receives(hwnd) ? one(sent) : defaultProcedure(guest, hwnd, message, wParam, joined(lParam, upper?.lParam)) ?? 0;
}

function* broadcast(guest: WindowGuest, sent: Sent, send: (sent: Sent) => number | Sending): Sending {
    const targets: number[] = [];
    guest.windows.forEachTopLevel(({ hwnd }) => { targets.push(hwnd); });
    for (const hwnd of targets) {
        const sending = windows.has(hwnd) ? send({ ...sent, hwnd }) : 0;
        if (typeof sending !== "number") yield* sending;
    }
    guest.upper = 0;
    return 1;
}

/** Whether `hwnd` names a window, or all of them. */
const names = (hwnd: number): boolean => hwnd === HWND_BROADCAST || windows.has(hwnd);

/** SendMessage. */
export function sendMessage(guest: WindowGuest, sent: Sent): number | Sending {
    if (sent.hwnd === HWND_BROADCAST) return broadcast(guest, sent, each => ask(guest, each));
    guest.upper = 0;
    return windows.has(sent.hwnd) ? ask(guest, sent) : fail(guest, ERROR_INVALID_WINDOW_HANDLE);
}

function* sendPatiently(guest: WindowGuest, sent: Sent & { patience: Patience }, flags: number, resultAt: number, known: number | undefined): Sending {
    guest.upper = 0;
    const sending = known ?? sendMessage(guest, sent), answer = typeof sending === "number" ? sending : yield* sending;
    const { failure } = sent.patience;
    // The time is up for each window alone, and nobody hears which of them it was.
    if (sent.hwnd !== HWND_BROADCAST) {
        if (failure === "timeout") return fail(guest, ERROR_TIMEOUT);
        if (failure === "gone" && (flags & SMTO.ERRORONEXIT) !== 0) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    }
    if (resultAt !== 0) {
        guest.memory.setU32(resultAt, answer);
        if (guest.memory.pointerSize === 8) guest.memory.setU32(resultAt + 4, guest.upper);
    }
    return 1;
}

/** SendMessageTimeout. `known` is the answer of a window whose messages we handle ourselves. */
export function sendMessageTimeout(guest: WindowGuest, sent: Sent, flags: number, timeoutMs: number, resultAt: number, known?: number): number | Sending {
    if (!names(sent.hwnd)) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    let milliseconds = timeoutMs || Infinity;
    if ((flags & SMTO.ABORTIFHUNG) !== 0) milliseconds = Math.min(milliseconds, HUNG_MS);
    if ((flags & SMTO.NOTIMEOUTIFNOTHUNG) !== 0) milliseconds = Math.max(milliseconds, HUNG_MS);
    return sendPatiently(guest, { ...sent, patience: { milliseconds, deaf: (flags & SMTO.BLOCK) !== 0 } }, flags, resultAt, known);
}

function* sendHere(guest: WindowGuest, sent: Sent, completion: Completion | undefined, known: number | undefined): Sending {
    guest.upper = 0;
    const sending = known ?? ask(guest, sent), answer = typeof sending === "number" ? sending : yield* sending;
    if (completion) yield report(guest, sent, completion, answer, guest.upper);
    return 1;
}

/** SendNotifyMessage, and SendMessageCallback with a completion: only a window of the calling thread answers before they return. */
export function sendWithoutWaiting(guest: WindowGuest, sent: Sent, completion?: Completion, known?: number): number | Sending {
    if (!names(sent.hwnd)) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    const send = (each: Sent): number | Sending => {
        const thread = known === undefined ? otherThread(guest, each.hwnd) : 0;
        if (thread === 0) return sendHere(guest, each, completion, known);
        deliver(guest, thread, each, completion);
        return 1;
    };
    return sent.hwnd === HWND_BROADCAST ? broadcast(guest, sent, send) : send(sent);
}

function said(guest: WindowGuest, wide: boolean, hwnd: number, message: number, wParam: number, wUpper: number, lParam: number, lUpper: number): Sent {
    return { hwnd, message, wParam, lParam, wide, upper: guest.memory.pointerSize === 8 ? { wParam: wUpper, lParam: lUpper } : undefined };
}

/** The i386 functions of these names ask our controls first (modules/user32/message.ts). */
export const SEND_EXPORTS: SendingExports<WindowGuest> = {
    ...ansiAndWide<WindowGuest, number | Sending>("SendMessage", "humm:m", wide => (guest, hwnd, message, w, wUpper, l, lUpper) =>
        sendMessage(guest, said(guest, wide, hwnd!, message!, w!, wUpper!, l!, lUpper!))),
    ...ansiAndWide<WindowGuest, number | Sending>("SendMessageTimeout", "hummuup:u", wide => (guest, hwnd, message, w, wUpper, l, lUpper, flags, timeoutMs, resultAt) =>
        sendMessageTimeout(guest, said(guest, wide, hwnd!, message!, w!, wUpper!, l!, lUpper!), flags!, timeoutMs!, resultAt!)),
    ...ansiAndWide<WindowGuest, number | Sending>("SendNotifyMessage", "humm:u", wide => (guest, hwnd, message, w, wUpper, l, lUpper) =>
        sendWithoutWaiting(guest, said(guest, wide, hwnd!, message!, w!, wUpper!, l!, lUpper!))),
    ...ansiAndWide<WindowGuest, number | Sending>("SendMessageCallback", "hummpm:u", wide => (guest, hwnd, message, w, wUpper, l, lUpper, address, data, dataUpper) =>
        sendWithoutWaiting(guest, said(guest, wide, hwnd!, message!, w!, wUpper!, l!, lUpper!), address ? { address, data: data!, dataUpper: dataUpper! } : undefined)),
};

export const REPLY_EXPORTS: SharedExports<WindowGuest> = {
    ReplyMessage: ["m:u", reply],
    InSendMessage: [":u", guest => +((handling(guest) & (ISMEX.SEND | ISMEX.REPLIED)) === ISMEX.SEND)],
    InSendMessageEx: ["p:u", handling],
};
