/**
 * Messages sent to a window of another thread. Only that thread may run the procedure, so a message
 * waits here until the thread is inside a function that takes messages. There it comes before
 * everything in the queue, whatever the filter says. The sender sleeps until it has the answer, and
 * runs what other threads send to it in the meantime: they may be waiting for each other.
 */
import { INFINITE, WAIT_FAILED } from "../../core/scheduler/types";
import { windows } from "../../modules/user32/shared-state";
import { TimeService } from "../../runtime/time";
import type { Called, Sending, Sent } from "./sending";
import type { WindowGuest } from "./user-guest";

/** What InSendMessageEx tells about the message that a thread is handling. */
export const ISMEX = { NOSEND: 0, SEND: 1, NOTIFY: 2, CALLBACK: 4, REPLIED: 8 } as const;

/** The SendAsyncProc of SendMessageCallback, and what it is told besides the answer. */
export interface Completion { readonly address: number; readonly data: number; readonly dataUpper: number }

interface Delivery {
    readonly sent: Sent;
    readonly kind: typeof ISMEX.SEND | typeof ISMEX.NOTIFY | typeof ISMEX.CALLBACK;
    readonly from: number;
    readonly completion?: Completion;
    /** Nobody waits for an answer any more, or it is there. */
    settled: boolean;
    replied: boolean;
    answer: number;
    upper: number;
    gone: boolean;
}

/** What each thread has to run the next time it takes messages. */
// @refuse(a message sent to another thread is on its way)
const arrived = new Map<number, (Delivery | Called)[]>();
/** What each thread is running of it, the innermost one last. */
// @refuse(a message sent to another thread is on its way)
const running = new Map<number, Delivery[]>();
/** The event that a thread sleeps on while it waits for an answer. */
// @refuse(a message sent to another thread is on its way)
const alarms = new Map<number, number>();

function put<Item>(lists: Map<number, Item[]>, thread: number, item: Item): void {
    const list = lists.get(thread);
    if (list) list.push(item);
    else lists.set(thread, [item]);
}

function take<Item>(lists: Map<number, Item[]>, thread: number, item: Item): void {
    const list = lists.get(thread), at = list?.indexOf(item) ?? -1;
    if (at < 0) return;
    list!.splice(at, 1);
    if (list!.length === 0) lists.delete(thread);
}

function wake(guest: WindowGuest, thread: number): void {
    const alarm = alarms.get(thread);
    if (alarm !== undefined) guest.kernel.setEvent(alarm);
}

function arrive(guest: WindowGuest, thread: number, item: Delivery | Called): void {
    put(arrived, thread, item);
    wake(guest, thread);
    guest.interrupt(thread);
}

/** Any 64 bits for a 64-bit program, the lower half alone for an i386 one. */
export const whole = (guest: WindowGuest, low: number, high: number): number | bigint =>
    guest.memory.pointerSize === 4 ? low : BigInt(high) << 32n | BigInt(low);

/** The call of `completion` with the answer to the message. */
export function report(guest: WindowGuest, { hwnd, message }: Sent, { address, data, dataUpper }: Completion, answer: number, upper: number): Called {
    return { address, args: [hwnd, message, whole(guest, data, dataUpper), whole(guest, answer, upper)] };
}

function settle(guest: WindowGuest, delivery: Delivery, answer: number, upper: number, gone = false): void {
    if (delivery.settled) return;
    Object.assign(delivery, { settled: true, answer, upper, gone });
    const { sent, from, completion } = delivery;
    if (completion === undefined) wake(guest, from);
    else if (guest.kernel.isThreadAlive(from)) arrive(guest, from, report(guest, sent, completion, answer, upper));
}

/** Whether `thread`, or any thread, has to run something before it goes on taking messages. */
export const hasSentMessages = (thread?: number): boolean => thread === undefined ? arrived.size > 0 : arrived.has(thread);

/** Whether a message is on its way, waiting or being handled. */
export const sentMessagesInFlight = (): boolean => arrived.size > 0 || running.size > 0 || alarms.size > 0;

/** Runs everything that has arrived for `thread`, which is inside a function that takes messages. */
export function* takeSentMessages(guest: WindowGuest, thread: number): Sending {
    for (let next; (next = arrived.get(thread)?.[0]) !== undefined;) {
        take(arrived, thread, next);
        if ("address" in next) {
            yield next;
            continue;
        }
        if (!windows.has(next.sent.hwnd)) {
            settle(guest, next, 0, 0, true);
            continue;
        }
        put(running, thread, next);
        const answer = yield next.sent;
        take(running, thread, next);
        settle(guest, next, answer, guest.upper);
    }
    return 0;
}

/** The thread that has to answer a message to `hwnd` itself, 0 when `caller` can do it. */
export function otherThread(guest: WindowGuest, hwnd: number, caller = guest.kernel.getCurrentThreadId()): number {
    const owner = guest.windows.getWindowOwnerThread(hwnd);
    return owner !== caller && owner !== 0 && guest.receives(hwnd) && guest.kernel.isThreadAlive(owner) ? owner : 0;
}

/** Sends without waiting. With a completion the sender hears the answer when it takes messages. */
export function deliver(guest: WindowGuest, to: number, sent: Sent, completion?: Completion): void {
    arrive(guest, to, make(guest.kernel.getCurrentThreadId(), sent, completion ? ISMEX.CALLBACK : ISMEX.NOTIFY, completion));
}

const make = (from: number, sent: Sent, kind: Delivery["kind"], completion?: Completion): Delivery =>
    ({ sent, kind, from, completion, settled: false, replied: false, answer: 0, upper: 0, gone: false });

function removeAlarm(guest: WindowGuest, thread: number): void {
    const alarm = alarms.get(thread);
    if (alarm === undefined) return;
    alarms.delete(thread);
    guest.kernel.syncObjects.closeEvent(alarm);
}

/** Sends to the thread `to` and gives its answer. The drivers of conversations use it wherever `otherThread` finds one. */
export function* exchange(guest: WindowGuest, from: number, to: number, sent: Sent): Sending {
    const delivery = make(from, sent, ISMEX.SEND), clock = TimeService.getInstance();
    const { patience } = sent, end = clock.nowMs() + (patience?.milliseconds ?? Infinity);
    // A message that the thread runs while it waits can make it wait again.
    const outer = alarms.get(from), alarm = outer ?? guest.kernel.createEvent(false, false);
    alarms.set(from, alarm);
    arrive(guest, to, delivery);
    while (!delivery.settled) {
        if (!patience?.deaf && hasSentMessages(from)) {
            yield* takeSentMessages(guest, from);
            continue;
        }
        const left = Math.ceil(end - clock.nowMs());
        const late = left <= 0;
        if (!late && (yield guest.pause(alarm, left === Infinity ? INFINITE : left)) !== WAIT_FAILED) continue;
        // What the message points to belongs to the sender, who goes on now.
        take(arrived, to, delivery);
        delivery.settled = true;
        if (patience) patience.failure = late ? "timeout" : "gone";
    }
    if (outer === undefined) removeAlarm(guest, from);
    if (delivery.gone && patience) patience.failure = "gone";
    guest.upper = delivery.upper;
    return delivery.answer;
}

/** ReplyMessage: the sender goes on, and the procedure too. */
export function reply(guest: WindowGuest, answer: number, upper: number): number {
    const delivery = running.get(guest.kernel.getCurrentThreadId())?.at(-1);
    if (delivery === undefined || delivery.replied) return 0;
    delivery.replied = true;
    settle(guest, delivery, answer, upper);
    return 1;
}

/** InSendMessageEx. A message that the thread has sent to its own window does not count. */
export function handling(guest: WindowGuest): number {
    const delivery = running.get(guest.kernel.getCurrentThreadId())?.at(-1);
    return delivery === undefined ? ISMEX.NOSEND : delivery.kind | (delivery.replied ? ISMEX.REPLIED : 0);
}

const isDelivery = (item: Delivery | Called): item is Delivery => !("address" in item);

/** The window is gone: who still waits for it to answer gets 0. */
export function forgetSentMessages(guest: WindowGuest, hwnd: number): void {
    for (const [thread, items] of [...arrived]) {
        for (const item of items.filter(isDelivery)) {
            if (item.sent.hwnd !== hwnd) continue;
            take(arrived, thread, item);
            settle(guest, item, 0, 0, true);
        }
    }
}

/** The thread has ended: who waits for it gets 0, and what it has sent itself reaches nobody any more. */
export function endSentMessages(guest: WindowGuest, thread: number): void {
    const unanswered = [...(arrived.get(thread) ?? []), ...(running.get(thread) ?? [])];
    arrived.delete(thread);
    running.delete(thread);
    for (const [to, items] of [...arrived]) {
        for (const item of items.filter(isDelivery)) if (item.from === thread && item.kind === ISMEX.SEND) take(arrived, to, item);
    }
    for (const item of unanswered) if (isDelivery(item)) settle(guest, item, 0, 0, true);
    removeAlarm(guest, thread);
}

export function resetSentMessages(): void {
    arrived.clear();
    running.clear();
    alarms.clear();
}
