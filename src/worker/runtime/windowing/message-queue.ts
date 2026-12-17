/**
 * High-performance message queue using ring buffer
 * - O(1) enqueue/dequeue
 * - Mouse move coalescing
 * - Priority-based retrieval (posted, input, WM_QUIT, WM_PAINT, WM_TIMER last)
 */

import { TimeService } from "../time";
import type { FieldPolicy } from "../../savestate/participant";

export interface Message {
    hwnd: number;
    message: number;
    wParam: number;
    lParam: number;
    time: number;
    ptX: number;  // screen coords for MSG.pt
    ptY: number;
    targetThreadId?: number;  // 0 or undefined = any thread; >0 = specific thread only
    keyStatePacked?: Uint8Array;
    /** dwExtraInfo of the input that produced it; GetMessageExtraInfo reads it back. */
    extraInfo?: number;
    hardwareMouse?: boolean;
    mouseEntry?: object;
    hitPending?: boolean;
    hitTest?: number;
    /** On a removed WM_MOUSEMOVE: the WM_SETCURSOR the retrieving call must SEND first. */
    sentSetCursor?: { wParam: number; lParam: number };
    /** Internal provenance: only a generated timer message restarts a USER timer. */
    generatedTimer?: boolean;
    timerEpoch?: number;
}

/**
 * The per-thread PostQuitMessage flag, owned by the scheduler. The queue only asks for it,
 * so WM_QUIT can be ordered against the messages the queue itself synthesizes.
 */
export interface QuitSource {
    /** Exit code of the thread's unconsumed PostQuitMessage, or null when none is pending. */
    pending(threadId: number): { exitCode: number } | null;
    /** WM_QUIT was retrieved: clear the thread's flag. */
    consume(threadId: number): void;
}

const WM_QUIT = 0x0012;
const WM_SETCURSOR = 0x0020;
const WM_MOUSEMOVE = 0x0200;
const WM_MOUSELAST = 0x020e;

function markHardwareMouse(msg: Message | null): Message | null {
    if (msg && msg.hwnd && msg.message >= WM_MOUSEMOVE && msg.message <= WM_MOUSELAST) msg.hardwareMouse = true;
    return msg;
}

const HT_CLIENT = 1;
const HT_TRANSPARENT = -1;

function nonClientMouseId(message: number): number {
    if ((message >= 0x0200 && message <= 0x0209) || (message >= 0x020B && message <= 0x020D)) {
        return message - 0x0200 + 0x00A0;
    }
    return 0;
}

const WM_PAINT = 0x000F;
const WM_TIMER = 0x0113;
let coalesceMouseMoveEnabled = true;

const QUEUE_SIZE = 256;
const KEY_STATE_BYTES = 256;

export type PendingMessage = {
    wParam: number;
    lParam: number;
    time: number;
    ptX: number;
    ptY: number;
    targetThreadId: number;
    keyStatePacked?: Uint8Array;
    extraInfo?: number;
    timerEpoch?: number;
    hardwareMouse?: boolean;
};

export const PENDING_MESSAGE_FIELDS = {
    wParam: 'save', lParam: 'save', time: 'save', ptX: 'save', ptY: 'save', targetThreadId: 'save',
    keyStatePacked: 'save', extraInfo: 'save', timerEpoch: 'save', hardwareMouse: 'save',
} as const satisfies Record<keyof PendingMessage, FieldPolicy>;

export type QueuedMessageRow = [
    hwnd: number, message: number, wParam: number, lParam: number, time: number,
    ptX: number, ptY: number, targetThreadId: number, extraInfo: number, keyState: Uint8Array | null,
];

export interface TimerPendingState { key: string; hwnd: number; pending: PendingMessage; materialized: boolean }

export interface MessageQueueState {
    posted: QueuedMessageRow[];
    input: QueuedMessageRow[];
    paintPending: Array<[number, PendingMessage]>;
    timerPending: TimerPendingState[];
    nextTimerMessage: number;
    lastMouseMove: Array<[number, PendingMessage]>;
    moveSetCursor: Array<[number, PendingMessage]>;
    lastDequeued: [ptX: number, ptY: number, time: number];
}

function copyPending(p: PendingMessage): PendingMessage {
    const out = {} as Record<string, unknown>;
    for (const key of Object.keys(PENDING_MESSAGE_FIELDS) as (keyof PendingMessage)[]) {
        const v = p[key];
        if (v === undefined) continue;
        out[key] = v instanceof Uint8Array ? v.slice() : v;
    }
    return out as PendingMessage;
}

(globalThis as Record<string, any>).h3QueueSetMouseMoveCoalescing = (enabled: boolean): boolean => {
    coalesceMouseMoveEnabled = !!enabled;
    return coalesceMouseMoveEnabled;
};

type RingClassifier = (hwnd: number, message: number, entry: object | undefined) => 0 | 1 | 2;

class RingBuffer {
    private capacity: number;
    private mask: number;
    private head = 0;
    private tail = 0;
    private count = 0;
    private hwnds: Uint32Array;
    private messages: Uint32Array;
    private wParams: Uint32Array;
    private lParams: Uint32Array;
    private times: Uint32Array;
    private ptXs: Int32Array;
    private ptYs: Int32Array;
    private targetThreadIds: Uint32Array;
    private keyStatePresent: Uint8Array;
    private keyStatesPacked: Uint8Array;
    private mouseEntries: (object | undefined)[] = [];
    private extraInfos: Uint32Array;

    constructor(capacity: number) {
        this.capacity = nextPowerOfTwo(capacity);
        this.mask = this.capacity - 1;
        this.hwnds = new Uint32Array(this.capacity);
        this.messages = new Uint32Array(this.capacity);
        this.wParams = new Uint32Array(this.capacity);
        this.lParams = new Uint32Array(this.capacity);
        this.times = new Uint32Array(this.capacity);
        this.ptXs = new Int32Array(this.capacity);
        this.ptYs = new Int32Array(this.capacity);
        this.targetThreadIds = new Uint32Array(this.capacity);
        this.keyStatePresent = new Uint8Array(this.capacity);
        this.keyStatesPacked = new Uint8Array(this.capacity * KEY_STATE_BYTES);
        this.extraInfos = new Uint32Array(this.capacity);
    }

    get length(): number {
        return this.count;
    }

    private setKeyStateSnapshot(idx: number, keyStatePacked?: Uint8Array): void {
        if (!keyStatePacked || keyStatePacked.length < KEY_STATE_BYTES) {
            this.keyStatePresent[idx] = 0;
            return;
        }
        this.keyStatePresent[idx] = 1;
        const offset = idx * KEY_STATE_BYTES;
        this.keyStatesPacked.set(keyStatePacked.subarray(0, KEY_STATE_BYTES), offset);
    }

    private getKeyStateSnapshot(idx: number): Uint8Array | undefined {
        if (this.keyStatePresent[idx] === 0) {
            return undefined;
        }
        const offset = idx * KEY_STATE_BYTES;
        return this.keyStatesPacked.slice(offset, offset + KEY_STATE_BYTES);
    }

    private matchesTargetThread(idx: number, callerThreadId: number): boolean {
        if (callerThreadId === 0) return true;
        const target = this.targetThreadIds[idx];
        return target === 0 || target === callerThreadId;
    }

    enqueue(
        hwnd: number,
        message: number,
        wParam: number,
        lParam: number,
        time: number,
        ptX = 0,
        ptY = 0,
        targetThreadId = 0,
        keyStatePacked?: Uint8Array,
        extraInfo = 0,
        mouseEntry?: object
    ): void {
        if (this.count === this.capacity) {
            this.head = (this.head + 1) & this.mask;
            this.count--;
        }
        const idx = this.tail;
        this.hwnds[idx] = hwnd >>> 0;
        this.messages[idx] = message >>> 0;
        this.wParams[idx] = wParam >>> 0;
        this.lParams[idx] = lParam >>> 0;
        this.times[idx] = time >>> 0;
        this.ptXs[idx] = ptX | 0;
        this.ptYs[idx] = ptY | 0;
        this.targetThreadIds[idx] = targetThreadId >>> 0;
        this.setKeyStateSnapshot(idx, keyStatePacked);
        this.mouseEntries[idx] = mouseEntry ?? (nonClientMouseId(message) ? {} : undefined);
        this.extraInfos[idx] = extraInfo >>> 0;
        this.tail = (this.tail + 1) & this.mask;
        this.count++;
    }

    captureRows(): QueuedMessageRow[] {
        const out: QueuedMessageRow[] = [];
        for (let i = 0; i < this.count; i++) {
            const idx = (this.head + i) & this.mask;
            out.push([
                this.hwnds[idx], this.messages[idx], this.wParams[idx], this.lParams[idx], this.times[idx],
                this.ptXs[idx], this.ptYs[idx], this.targetThreadIds[idx], this.extraInfos[idx],
                this.getKeyStateSnapshot(idx) ?? null,
            ]);
        }
        return out;
    }

    restoreRows(rows: readonly QueuedMessageRow[]): void {
        if (rows.length > this.capacity) throw new Error(`message queue: ${rows.length} saved entries exceed the capacity ${this.capacity}`);
        this.head = 0;
        this.tail = 0;
        this.count = 0;
        this.keyStatePresent.fill(0);
        for (const [hwnd, message, wParam, lParam, time, ptX, ptY, target, extra, keyState] of rows) {
            this.enqueue(hwnd, message, wParam, lParam, time, ptX, ptY, target, keyState ?? undefined, extra);
        }
    }

    /** Every entry in arrival order, with the thread filter that gates it. Diagnostic only. */
    snapshot(): Array<{ hwnd: number; message: number; wParam: number; lParam: number; targetThreadId: number }> {
        const out = [];
        for (let i = 0; i < this.count; i++) {
            const idx = (this.head + i) & this.mask;
            out.push({
                hwnd: this.hwnds[idx], message: this.messages[idx],
                wParam: this.wParams[idx], lParam: this.lParams[idx],
                targetThreadId: this.targetThreadIds[idx],
            });
        }
        return out;
    }

    dequeue(callerThreadId = 0): Message | null {
        if (this.count === 0) return null;
        // If callerThreadId specified, scan for matching message (target=0 or target=caller)
        if (callerThreadId > 0) {
            for (let i = 0; i < this.count; i++) {
                const idx = (this.head + i) & this.mask;
                const target = this.targetThreadIds[idx];
                if (this.matchesTargetThread(idx, callerThreadId)) {
                    const result: Message = {
                        hwnd: this.hwnds[idx],
                        message: this.messages[idx],
                        wParam: this.wParams[idx],
                        lParam: this.lParams[idx],
                        time: this.times[idx],
                        ptX: this.ptXs[idx],
                        mouseEntry: this.mouseEntries[idx],
                        ptY: this.ptYs[idx],
                        targetThreadId: target,
                        keyStatePacked: this.getKeyStateSnapshot(idx),
                        extraInfo: this.extraInfos[idx],
                    };
                    // Remove by shifting earlier entries forward
                    for (let j = i; j > 0; j--) {
                        const dst = (this.head + j) & this.mask;
                        const src = (this.head + j - 1) & this.mask;
                        this.hwnds[dst] = this.hwnds[src];
                        this.messages[dst] = this.messages[src];
                        this.wParams[dst] = this.wParams[src];
                        this.lParams[dst] = this.lParams[src];
                        this.times[dst] = this.times[src];
                        this.ptXs[dst] = this.ptXs[src];
                        this.ptYs[dst] = this.ptYs[src];
                        this.targetThreadIds[dst] = this.targetThreadIds[src];
                        this.mouseEntries[dst] = this.mouseEntries[src];
                        this.extraInfos[dst] = this.extraInfos[src];
                        this.keyStatePresent[dst] = this.keyStatePresent[src];
                        if (this.keyStatePresent[src]) {
                            const dstOffset = dst * KEY_STATE_BYTES;
                            const srcOffset = src * KEY_STATE_BYTES;
                            this.keyStatesPacked.set(
                                this.keyStatesPacked.subarray(srcOffset, srcOffset + KEY_STATE_BYTES),
                                dstOffset
                            );
                        }
                    }
                    this.head = (this.head + 1) & this.mask;
                    this.count--;
                    return result;
                }
            }
            return null;
        }
        // No thread filter — take head. The target still travels with the message: a caller
        // that drains and re-queues (removeWindow) must hand it back to the same thread.
        const idx = this.head;
        this.head = (this.head + 1) & this.mask;
        this.count--;
        return {
            hwnd: this.hwnds[idx],
            message: this.messages[idx],
            wParam: this.wParams[idx],
            lParam: this.lParams[idx],
            time: this.times[idx],
            ptX: this.ptXs[idx],
            mouseEntry: this.mouseEntries[idx],
            ptY: this.ptYs[idx],
            targetThreadId: this.targetThreadIds[idx],
            keyStatePacked: this.getKeyStateSnapshot(idx),
            extraInfo: this.extraInfos[idx],
        };
    }

    peek(callerThreadId = 0): Message | null {
        if (this.count === 0) return null;
        if (callerThreadId > 0) {
            for (let i = 0; i < this.count; i++) {
                const idx = (this.head + i) & this.mask;
                if (!this.matchesTargetThread(idx, callerThreadId)) continue;
                return {
                    hwnd: this.hwnds[idx],
                    message: this.messages[idx],
                    wParam: this.wParams[idx],
                    lParam: this.lParams[idx],
                    time: this.times[idx],
                    ptX: this.ptXs[idx],
                    mouseEntry: this.mouseEntries[idx],
                    ptY: this.ptYs[idx],
                };
            }
            return null;
        }
        const idx = this.head;
        return {
            hwnd: this.hwnds[idx],
            message: this.messages[idx],
            wParam: this.wParams[idx],
            lParam: this.lParams[idx],
            time: this.times[idx],
            ptX: this.ptXs[idx],
            mouseEntry: this.mouseEntries[idx],
            ptY: this.ptYs[idx],
        };
    }

    /**
     * Dequeue first message matching the filter range.
     * If msgMin=0 and msgMax=0, matches all (same as dequeue()).
     * Removes the matched entry by shifting earlier entries forward to close the gap.
     */
    dequeueFiltered(msgMin: number, msgMax: number, callerThreadId = 0, classify?: RingClassifier): Message | null {
        if (this.count === 0) return null;
        if (msgMin === 0 && msgMax === 0) return this.dequeue(callerThreadId);

        for (let i = 0; i < this.count; i++) {
            const idx = (this.head + i) & this.mask;
            const msg = this.messages[idx];
            const verdict = classify ? classify(this.hwnds[idx], msg, this.mouseEntries[idx]) : (msg >= msgMin && msg <= msgMax ? 1 : 0);
            if (verdict !== 0 && this.matchesTargetThread(idx, callerThreadId)) {
                if (verdict === 2) {
                    return {
                        hwnd: this.hwnds[idx], message: msg, wParam: this.wParams[idx], lParam: this.lParams[idx],
                        time: this.times[idx], ptX: this.ptXs[idx], ptY: this.ptYs[idx], mouseEntry: this.mouseEntries[idx],
                        targetThreadId: this.targetThreadIds[idx], keyStatePacked: this.getKeyStateSnapshot(idx),
                        extraInfo: this.extraInfos[idx], hitPending: true,
                    };
                }
                const result: Message = {
                    hwnd: this.hwnds[idx],
                    message: msg,
                    wParam: this.wParams[idx],
                    lParam: this.lParams[idx],
                    time: this.times[idx],
                    ptX: this.ptXs[idx],
                    mouseEntry: this.mouseEntries[idx],
                    ptY: this.ptYs[idx],
                    targetThreadId: this.targetThreadIds[idx],
                    keyStatePacked: this.getKeyStateSnapshot(idx),
                    extraInfo: this.extraInfos[idx],
                };
                // Shift earlier entries forward to close the gap
                for (let j = i; j > 0; j--) {
                    const dst = (this.head + j) & this.mask;
                    const src = (this.head + j - 1) & this.mask;
                    this.hwnds[dst] = this.hwnds[src];
                    this.messages[dst] = this.messages[src];
                    this.wParams[dst] = this.wParams[src];
                    this.lParams[dst] = this.lParams[src];
                    this.times[dst] = this.times[src];
                    this.ptXs[dst] = this.ptXs[src];
                    this.ptYs[dst] = this.ptYs[src];
                    this.targetThreadIds[dst] = this.targetThreadIds[src];
                    this.mouseEntries[dst] = this.mouseEntries[src];
                    this.extraInfos[dst] = this.extraInfos[src];
                    this.keyStatePresent[dst] = this.keyStatePresent[src];
                    if (this.keyStatePresent[src]) {
                        const dstOffset = dst * KEY_STATE_BYTES;
                        const srcOffset = src * KEY_STATE_BYTES;
                        this.keyStatesPacked.set(
                            this.keyStatesPacked.subarray(srcOffset, srcOffset + KEY_STATE_BYTES),
                            dstOffset
                        );
                    }
                }
                this.head = (this.head + 1) & this.mask;
                this.count--;
                return result;
            }
        }
        return null;
    }

    /**
     * Peek first message matching the filter range (no removal).
     */
    peekFiltered(msgMin: number, msgMax: number, callerThreadId = 0, classify?: RingClassifier): Message | null {
        if (this.count === 0) return null;
        if (msgMin === 0 && msgMax === 0) return this.peek(callerThreadId);

        for (let i = 0; i < this.count; i++) {
            const idx = (this.head + i) & this.mask;
            const msg = this.messages[idx];
            const verdict = classify ? classify(this.hwnds[idx], msg, this.mouseEntries[idx]) : (msg >= msgMin && msg <= msgMax ? 1 : 0);
            if (verdict !== 0 && this.matchesTargetThread(idx, callerThreadId)) {
                return {
                    ...(verdict === 2 ? { hitPending: true } : {}),
                    hwnd: this.hwnds[idx],
                    message: msg,
                    wParam: this.wParams[idx],
                    lParam: this.lParams[idx],
                    time: this.times[idx],
                    ptX: this.ptXs[idx],
                    mouseEntry: this.mouseEntries[idx],
                    ptY: this.ptYs[idx],
                };
            }
        }
        return null;
    }

    /**
     * Check if any message matches the filter range.
     */
    hasFiltered(msgMin: number, msgMax: number, callerThreadId = 0, classify?: RingClassifier): boolean {
        if (this.count === 0) return false;

        for (let i = 0; i < this.count; i++) {
            const idx = (this.head + i) & this.mask;
            const msg = this.messages[idx];
            const matchesFilter = (msgMin === 0 && msgMax === 0) ||
                (classify ? classify(this.hwnds[idx], msg, this.mouseEntries[idx]) !== 0 : (msg >= msgMin && msg <= msgMax));
            if (matchesFilter && this.matchesTargetThread(idx, callerThreadId)) return true;
        }
        return false;
    }
}

function nextPowerOfTwo(value: number): number {
    let v = value | 0;
    v--;
    v |= v >> 1;
    v |= v >> 2;
    v |= v >> 4;
    v |= v >> 8;
    v |= v >> 16;
    v++;
    return v > 0 ? v : 1;
}

export class MessageQueue {
    private hitResults = new WeakMap<object, number>();

    // USER retrieves posted messages before hardware input (GetMessage docs: sent,
    // posted, input, WM_PAINT, WM_TIMER). TranslateMessage POSTS its WM_CHAR, so a
    // character overtakes the WM_KEYUP already waiting in the input queue.
    private postedQueue = new RingBuffer(QUEUE_SIZE);
    private inputQueue = new RingBuffer(QUEUE_SIZE);  // hardware: mouse, keyboard
    private paintPending: Map<number, PendingMessage> = new Map(); // hwnd -> pending paint
    // USER synthesizes at most one pending WM_TIMER per (thread, window, id).
    // Keeping ticks as ordinary posts can permanently starve a modal loop's idle path.
    private timerPending: Map<string, { hwnd: number; pending: PendingMessage; materialized: boolean }> = new Map();
    private nextTimerMessage = 1;

    captureState(): MessageQueueState {
        const rows = (m: Map<number, PendingMessage>): Array<[number, PendingMessage]> => [...m].map(([h, p]) => [h, copyPending(p)]);
        return {
            posted: this.postedQueue.captureRows(),
            input: this.inputQueue.captureRows(),
            paintPending: rows(this.paintPending),
            timerPending: [...this.timerPending].map(([key, e]) => ({ key, hwnd: e.hwnd, pending: copyPending(e.pending), materialized: e.materialized })),
            nextTimerMessage: this.nextTimerMessage,
            lastMouseMove: rows(this.lastMouseMove),
            moveSetCursor: rows(this.moveSetCursor),
            lastDequeued: [this.lastDequeuedPtX, this.lastDequeuedPtY, this.lastDequeuedTime],
        };
    }

    restoreState(s: MessageQueueState): void {
        const map = (rows: Array<[number, PendingMessage]>) => new Map(rows.map(([h, p]) => [h, copyPending(p)]));
        this.postedQueue.restoreRows(s.posted);
        this.inputQueue.restoreRows(s.input);
        this.paintPending = map(s.paintPending);
        this.timerPending = new Map(s.timerPending.map(e => [e.key, { hwnd: e.hwnd, pending: copyPending(e.pending), materialized: e.materialized }]));
        this.nextTimerMessage = s.nextTimerMessage;
        this.lastMouseMove = map(s.lastMouseMove);
        // The numbers are not part of the state. Every restored pending move is new to
        // every thread: unnumbered, it would be pending and never reported.
        this.moveSeq.clear();
        this.seenMoveSeq.clear();
        for (const hwnd of this.lastMouseMove.keys()) this.noteMoveQueued(hwnd);
        this.moveSetCursor = map(s.moveSetCursor);
        [this.lastDequeuedPtX, this.lastDequeuedPtY, this.lastDequeuedTime] = s.lastDequeued;
        for (const w of this.waiters) w.settled = true;
        this.waiters = [];
    }

    /** A due timer is generated lazily; a WM_TIMER already returned by PM_NOREMOVE survives cancellation. */
    cancelTimer(hwnd: number, id: number): void {
        for (const [key, entry] of this.timerPending) {
            if (entry.hwnd === (hwnd >>> 0) && (entry.pending.wParam >>> 0) === (id >>> 0) && !entry.materialized) {
                this.timerPending.delete(key);
            }
        }
    }

    // Mouse coalescing - only keep latest per hwnd
    private lastMouseMove: Map<number, PendingMessage> = new Map();
    // The WM_SETCURSOR a mouse move carries (HIWORD(lParam) = WM_MOUSEMOVE) coalesces WITH
    // that move and rides out on it as `sentSetCursor`: Windows SENDS it from inside the
    // call that retrieves the mouse message, so it never occupies a retrieval of its own.
    // Queued per move it flushed every pending move (a one-message-per-frame pump replayed
    // the pointer's whole path); retrieved separately, each new move's copy jumped ahead
    // of the still-pending move and starved it.
    private moveSetCursor: Map<number, PendingMessage> = new Map();
    private waiters: Array<{ deliver: (msg: Message) => void; settled: boolean; threadId: number; msgMin: number; msgMax: number }> = [];

    // Wake-reason telemetry: classifies how each waitForMessage park ends —
    // a real message delivered via drainWaiters (by msg type), a coalesced/paint
    // flushed on timeout, or the bare 4ms WM_NULL idle poll. Headline question:
    // is the GetMessage idle "waiting for work that isn't coming" (WM_NULL-dominated
    // = inherent) or steadily woken by a real driver (e.g. WM_TIMER frame pacing)?
    private wakeStats = {
        since: performance.now(),
        parkCount: 0,
        sumLatencyMs: 0,
        maxLatencyMs: 0,
        timeoutNull: 0,
        deliverByMsg: new Map<number, number>(),
        timeoutPendingByMsg: new Map<number, number>(),
    };

    private recordWake(kind: 'deliver' | 'timeout-pending' | 'null', msgType: number, parkStartMs: number): void {
        const lat = performance.now() - parkStartMs;
        const s = this.wakeStats;
        s.parkCount++;
        s.sumLatencyMs += lat;
        if (lat > s.maxLatencyMs) s.maxLatencyMs = lat;
        if (kind === 'null') s.timeoutNull++;
        else if (kind === 'deliver') s.deliverByMsg.set(msgType, (s.deliverByMsg.get(msgType) ?? 0) + 1);
        else s.timeoutPendingByMsg.set(msgType, (s.timeoutPendingByMsg.get(msgType) ?? 0) + 1);
    }

    /** Snapshot wake-reason telemetry (for msgWakeReport() console helper). */
    getWakeStats(): {
        windowMs: number; parkCount: number; avgLatencyMs: number; maxLatencyMs: number;
        timeoutNull: number; deliverByMsg: Array<{ msg: string; count: number }>;
        timeoutPendingByMsg: Array<{ msg: string; count: number }>;
    } {
        const s = this.wakeStats;
        const fmt = (m: Map<number, number>) => [...m.entries()]
            .map(([msg, count]) => ({ msg: '0x' + msg.toString(16), count }))
            .sort((a, b) => b.count - a.count);
        return {
            windowMs: Math.round(performance.now() - s.since),
            parkCount: s.parkCount,
            avgLatencyMs: s.parkCount > 0 ? +(s.sumLatencyMs / s.parkCount).toFixed(2) : 0,
            maxLatencyMs: +s.maxLatencyMs.toFixed(1),
            timeoutNull: s.timeoutNull,
            deliverByMsg: fmt(s.deliverByMsg),
            timeoutPendingByMsg: fmt(s.timeoutPendingByMsg),
        };
    }

    /** Reset wake-reason telemetry window. */
    resetWakeStats(): void {
        this.wakeStats.since = performance.now();
        this.wakeStats.parkCount = 0;
        this.wakeStats.sumLatencyMs = 0;
        this.wakeStats.maxLatencyMs = 0;
        this.wakeStats.timeoutNull = 0;
        this.wakeStats.deliverByMsg.clear();
        this.wakeStats.timeoutPendingByMsg.clear();
    }

    // Input poll callback - called when waiting for messages
    private inputPollCallback: (() => void) | null = null;
    private quitSource: QuitSource | null = null;
    private keyStateCallback: ((packed: Uint8Array, threadId: number) => void) | null = null;

    // Last dequeued message coordinates/time for GetMessagePos/GetMessageTime
    lastDequeuedPtX = 0;
    lastDequeuedPtY = 0;
    lastDequeuedTime = 0;

    /** Track coordinates/time from the last dequeued message. */

    setHitTest(msg: Message, hit: number): void {
        if (msg.hardwareMouse && msg.mouseEntry) this.hitResults.set(msg.mouseEntry, hit | 0);
    }

    private classifyMouse(msgMin: number, msgMax: number, hardware: boolean) {
        return (hwnd: number, message: number, entry: object | undefined): 0 | 1 | 2 => {
            const inRange = (id: number) => id >= msgMin && id <= msgMax;
            const nonClient = hardware && hwnd ? nonClientMouseId(message) : 0;
            if (!nonClient) return inRange(message) ? 1 : 0;
            const hit = entry && this.hitResults.get(entry);
            if (hit === undefined) return inRange(message) || inRange(nonClient) ? 2 : 0;
            return inRange(hit === HT_CLIENT || hit === HT_TRANSPARENT ? message : nonClient) ? 1 : 0;
        };
    }

    private applyHit(msg: Message, consume: boolean): Message {
        if (!msg.hwnd || !msg.hardwareMouse || !msg.mouseEntry) return msg;
        const nonClient = nonClientMouseId(msg.message);
        if (!nonClient) return msg;
        const key = msg.mouseEntry;
        const hit = this.hitResults.get(key);
        if (hit === undefined) return msg;
        if (consume) this.hitResults.delete(key);
        const out: Message = { ...msg, hardwareMouse: true, hitTest: hit };
        if (hit !== HT_CLIENT && hit !== HT_TRANSPARENT) {
            const point = (((msg.ptY ?? 0) & 0xFFFF) << 16) | ((msg.ptX ?? 0) & 0xFFFF);
            out.message = nonClient;
            out.wParam = hit >>> 0;
            out.lParam = point >>> 0;
        }
        return out;
    }

    private moveMayMatch(msgMin: number, msgMax: number): boolean {
        const nc = nonClientMouseId(WM_MOUSEMOVE);
        return nc >= msgMin && nc <= msgMax;
    }

    private trackDequeued(msg: Message, callerThreadId: number): void {
        this.lastDequeuedPtX = msg.ptX ?? 0;
        this.lastDequeuedPtY = msg.ptY ?? 0;
        this.lastDequeuedTime = msg.time ?? 0;
        if (msg.keyStatePacked) this.keyStateCallback?.(msg.keyStatePacked, callerThreadId || msg.targetThreadId || 0);
    }

    setKeyStateCallback(callback: (packed: Uint8Array, threadId: number) => void): void {
        this.keyStateCallback = callback;
    }

    setQuitSource(source: QuitSource | null): void {
        this.quitSource = source;
    }

    /**
     * WM_QUIT for a thread whose PostQuitMessage flag is up. USER returns it after posted
     * messages and input but before the WM_PAINT and WM_TIMER it generates on demand, so a
     * window that keeps invalidating itself, or a running timer, cannot hold the quit back.
     * GetMessage/PeekMessage retrieve WM_QUIT regardless of wMsgFilterMin/wMsgFilterMax, so
     * the range is not consulted here.
     */
    private quitMessage(callerThreadId: number, remove: boolean): Message | null {
        if (!this.quitSource) return null;
        const quit = this.quitSource.pending(callerThreadId);
        if (!quit) return null;
        if (remove) this.quitSource.consume(callerThreadId);
        const msg: Message = {
            hwnd: 0, message: WM_QUIT, wParam: quit.exitCode, lParam: 0,
            time: TimeService.getInstance().guestTickMs() | 0, ptX: 0, ptY: 0,
        };
        if (remove) this.trackDequeued(msg, callerThreadId);
        return msg;
    }

    /**
     * Register a callback that will be called to poll for input when waiting
     */
    setInputPollCallback(callback: () => void): void {
        this.inputPollCallback = callback;
    }

    /**
     * @returns true if a discrete message was queued (callers should update the WASM queue flag).
     *          false for coalesced (WM_MOUSEMOVE) or deferred (WM_PAINT) messages.
     */
    enqueue(
        hwnd: number,
        msg: number,
        wParam: number,
        lParam: number,
        ptX = 0,
        ptY = 0,
        targetThreadId = 0,
        keyStatePacked?: Uint8Array,
        extraInfo = 0,
        synthesizedTimer = true,
        timerEpoch = 0,
        hardware = false
    ): boolean {
        const time = TimeService.getInstance().guestTickMs() | 0;

        if (msg === WM_SETCURSOR && (lParam >>> 16) === WM_MOUSEMOVE && coalesceMouseMoveEnabled) {
            this.moveSetCursor.set(hwnd, {
                wParam,
                lParam,
                time,
                ptX,
                ptY,
                targetThreadId,
                keyStatePacked: keyStatePacked ? keyStatePacked.slice(0, KEY_STATE_BYTES) : undefined,
                extraInfo,
            });
            return false;
        } else if (msg === WM_MOUSEMOVE && coalesceMouseMoveEnabled && (hardware || !this.lastMouseMove.get(hwnd)?.hardwareMouse)) {
            // Coalesce mouse moves - replace previous.
            // Do NOT wake waiters here: coalesced mouse moves are low-priority
            // and will be delivered when the next discrete event flushes them,
            // or when the waiter's 16ms timeout fires.  Waking on every coalesce
            // caused ~125fps spin in games using GetMessage/WaitMessage loops.
            const prior = this.lastMouseMove.get(hwnd);
            if (hardware && prior && !prior.hardwareMouse) {
                this.postedQueue.enqueue(hwnd, msg, prior.wParam, prior.lParam, prior.time, prior.ptX, prior.ptY,
                    prior.targetThreadId, prior.keyStatePacked, prior.extraInfo);
            }
            this.noteMoveQueued(hwnd);
            this.lastMouseMove.set(hwnd, {
                wParam,
                lParam,
                time,
                ptX,
                ptY,
                targetThreadId,
                keyStatePacked: keyStatePacked ? keyStatePacked.slice(0, KEY_STATE_BYTES) : undefined,
                extraInfo,
                hardwareMouse: hardware,
            });
            return false;
        } else if (msg === WM_PAINT) {
            // Only one WM_PAINT per window (lowest priority).
            this.paintPending.set(hwnd, {
                wParam,
                lParam,
                time,
                ptX,
                ptY,
                targetThreadId,
                keyStatePacked: keyStatePacked ? keyStatePacked.slice(0, KEY_STATE_BYTES) : undefined,
                extraInfo,
            });
            // Must wake waiters + set the WASM queue flag — otherwise PeekMessage fast path
            // spins in guest code forever while paint sits in paintPending (HL launcher).
            this.drainWaiters();
            return true;
        } else if (msg === WM_TIMER && synthesizedTimer) {
            const existing = [...this.timerPending].find(([, entry]) => !entry.materialized &&
                entry.hwnd === (hwnd >>> 0) && (entry.pending.wParam >>> 0) === (wParam >>> 0) &&
                (entry.pending.targetThreadId >>> 0) === (targetThreadId >>> 0));
            const key = existing?.[0] ?? String(this.nextTimerMessage++);
            this.timerPending.set(key, {
                materialized: false,
                hwnd: hwnd >>> 0,
                pending: {
                    wParam,
                    lParam,
                    time,
                    ptX,
                    ptY,
                    targetThreadId,
                    keyStatePacked: keyStatePacked ? keyStatePacked.slice(0, KEY_STATE_BYTES) : undefined,
                    extraInfo,
                    timerEpoch,
                },
            });
            this.drainWaiters();
            return true;
        } else if (!hardware) {
            this.postedQueue.enqueue(hwnd, msg, wParam, lParam, time, ptX, ptY, targetThreadId, keyStatePacked, extraInfo);
        } else {
            // Flush any pending mouse move (and its WM_SETCURSOR) before other input
            const pendingSetCursor = this.moveSetCursor.get(hwnd);
            if (pendingSetCursor) {
                this.inputQueue.enqueue(
                    hwnd, WM_SETCURSOR, pendingSetCursor.wParam, pendingSetCursor.lParam,
                    pendingSetCursor.time, pendingSetCursor.ptX, pendingSetCursor.ptY,
                    pendingSetCursor.targetThreadId, pendingSetCursor.keyStatePacked,
                    pendingSetCursor.extraInfo ?? 0
                );
                this.moveSetCursor.delete(hwnd);
            }
            const pendingMouse = this.lastMouseMove.get(hwnd);
            if (pendingMouse) {
                const queue = (pendingMouse.hardwareMouse || pendingSetCursor) ? this.inputQueue : this.postedQueue;
                queue.enqueue(
                    hwnd,
                    WM_MOUSEMOVE,
                    pendingMouse.wParam,
                    pendingMouse.lParam,
                    pendingMouse.time,
                    pendingMouse.ptX,
                    pendingMouse.ptY,
                    pendingMouse.targetThreadId,
                    pendingMouse.keyStatePacked,
                    pendingMouse.extraInfo ?? 0, pendingMouse
                );
                this.lastMouseMove.delete(hwnd);
            }
            this.inputQueue.enqueue(hwnd, msg, wParam, lParam, time, ptX, ptY, targetThreadId, keyStatePacked, extraInfo);
        }
        this.drainWaiters();
        return true;
    }

    /**
     * What is actually waiting, per tier, with each entry's target thread — the one
     * answer "posted but never retrieved" needs. A message can be in the queue and
     * still be invisible to the pumping thread (the target-thread filter), and nothing
     * else in a run reports that: the post looks perfect and the retrieval looks idle.
     */
    snapshot(): Record<string, unknown> {
        return {
            posted: this.postedQueue.snapshot(),
            input: this.inputQueue.snapshot(),
            mouseMove: [...this.lastMouseMove].map(([hwnd, p]) => ({ hwnd, targetThreadId: p.targetThreadId })),
            mouseSetCursor: [...this.moveSetCursor].map(([hwnd, p]) => ({ hwnd, targetThreadId: p.targetThreadId })),
            paint: [...this.paintPending].map(([hwnd, p]) => ({ hwnd, targetThreadId: p.targetThreadId })),
            timer: [...this.timerPending].map(([key, e]) => ({ key, hwnd: e.hwnd, targetThreadId: e.pending.targetThreadId })),
        };
    }

    // Every coalesced move gets the next number; a thread remembers the highest number
    // it was told about (takeNewMouseMove) or looked at (peek/dequeue with a filter that
    // admits WM_MOUSEMOVE). Numbers, not the move's contents: a thread with pending moves
    // on two of its windows must not be told about them alternately forever.
    // Not saved: restoreState numbers the restored pending moves afresh and forgets what
    // each thread saw, so a restored move is reported once more.
    private moveSeq: Map<number, number> = new Map();
    private nextMoveSeq = 1;
    private seenMoveSeq: Map<number, number> = new Map();

    private noteMoveQueued(hwnd: number): void {
        this.moveSeq.set(hwnd, this.nextMoveSeq++);
    }

    private noteMovesSeen(callerThreadId: number): void {
        const newest = this.nextMoveSeq - 1;
        if (this.seenMoveSeq.get(callerThreadId) !== newest) this.seenMoveSeq.set(callerThreadId, newest);
    }

    /**
     * Is there a coalesced mouse move for `callerThreadId` that is newer than anything
     * this thread has been told about or has looked at? Answers true once per new move.
     *
     * This is the "new input" MsgWaitForMultipleObjects waits for. A coalesced move
     * deliberately wakes nobody when it is queued, so a thread that pumps only when that
     * wait reports input would otherwise never retrieve one - and never be sent the
     * WM_SETCURSOR that travels with it.
     */
    takeNewMouseMove(callerThreadId: number): boolean {
        if (this.lastMouseMove.size === 0) return false;
        const seen = this.seenMoveSeq.get(callerThreadId) ?? 0;
        let newest = seen;
        for (const [hwnd, pending] of this.lastMouseMove) {
            if (callerThreadId !== 0 && pending.targetThreadId !== 0 && pending.targetThreadId !== callerThreadId) continue;
            const seq = this.moveSeq.get(hwnd) ?? 0;
            if (seq > newest) newest = seq;
        }
        if (newest === seen) return false;
        this.seenMoveSeq.set(callerThreadId, newest);
        return true;
    }

    hasPendingMoveSetCursor(msgMin = 0, msgMax = 0, callerThreadId = 0): boolean {
        if (this.moveSetCursor.size === 0) return false;
        if (!(msgMin === 0 && msgMax === 0) && !(WM_MOUSEMOVE >= msgMin && WM_MOUSEMOVE <= msgMax)) return false;
        for (const [hwnd, pending] of this.moveSetCursor) {
            if (!this.lastMouseMove.has(hwnd)) continue;
            if (callerThreadId > 0 && pending.targetThreadId > 0 && pending.targetThreadId !== callerThreadId) continue;
            return true;
        }
        return false;
    }

    dequeue(msgMin = 0, msgMax = 0, callerThreadId = 0): Message | null {
        const noFilter = msgMin === 0 && msgMax === 0;

        // 1. Posted, then hardware input (keyboard, buttons, etc)
        const queued = (noFilter
            ? this.postedQueue.dequeue(callerThreadId)
            : this.postedQueue.dequeueFiltered(msgMin, msgMax, callerThreadId))
            ?? markHardwareMouse(noFilter
                ? this.inputQueue.dequeue(callerThreadId)
                : this.inputQueue.dequeueFiltered(msgMin, msgMax, callerThreadId, this.classifyMouse(msgMin, msgMax, true)));
        if (queued?.hitPending) return queued;
        if (queued) {
            const delivered = this.applyHit(queued, true);
            this.trackDequeued(delivered, callerThreadId);
            return delivered;
        }

        // 2. Pending mouse moves (coalesced) — filter by owning thread to prevent
        // other threads (e.g. Galaxy audio) from stealing mouse messages.
        if (this.lastMouseMove.size > 0 && (noFilter || WM_MOUSEMOVE >= msgMin && WM_MOUSEMOVE <= msgMax || this.moveMayMatch(msgMin, msgMax))) {
            this.noteMovesSeen(callerThreadId);
            for (const [hwnd, pending] of this.lastMouseMove) {
                if (callerThreadId > 0 && pending.targetThreadId > 0
                    && pending.targetThreadId !== callerThreadId) {
                    continue; // belongs to another thread
                }
                const verdict = noFilter ? 1 : this.classifyMouse(msgMin, msgMax, !!(pending.hardwareMouse ?? this.moveSetCursor.has(hwnd)))(hwnd, WM_MOUSEMOVE, pending);
                if (verdict === 0) continue;
                if (verdict === 2) {
                    return {
                        hwnd, message: WM_MOUSEMOVE, wParam: pending.wParam, lParam: pending.lParam,
                        time: pending.time, ptX: pending.ptX, ptY: pending.ptY,
                        keyStatePacked: pending.keyStatePacked, extraInfo: pending.extraInfo,
                        hardwareMouse: true, mouseEntry: pending, hitPending: true,
                    };
                }
                this.lastMouseMove.delete(hwnd);
                const setCursor = this.moveSetCursor.get(hwnd);
                this.moveSetCursor.delete(hwnd);
                const msg: Message = {
                    hwnd,
                    message: WM_MOUSEMOVE,
                    wParam: pending.wParam,
                    lParam: pending.lParam,
                    time: pending.time,
                    ptX: pending.ptX,
                    ptY: pending.ptY,
                    keyStatePacked: pending.keyStatePacked,
                    extraInfo: pending.extraInfo,
                    mouseEntry: pending,
                    hardwareMouse: pending.hardwareMouse ?? !!setCursor,
                    ...(setCursor ? { sentSetCursor: { wParam: setCursor.wParam, lParam: setCursor.lParam } } : {}),
                };
                const delivered = this.applyHit(msg, true);
                this.trackDequeued(delivered, callerThreadId);
                return delivered;
            }
        }

        // 3. WM_QUIT, ahead of the messages generated below (whatever range was asked for).
        const quit = this.quitMessage(callerThreadId, true);
        if (quit) return quit;

        // 4. WM_PAINT precedes synthesized timers in USER's retrieval order.
        if (this.paintPending.size > 0 && (noFilter || (WM_PAINT >= msgMin && WM_PAINT <= msgMax))) {
            for (const [hwnd, pending] of this.paintPending) {
                if (callerThreadId > 0 && pending.targetThreadId > 0
                    && pending.targetThreadId !== callerThreadId) continue;
                this.paintPending.delete(hwnd);
                const msg: Message = {
                    hwnd, message: WM_PAINT,
                    wParam: pending.wParam, lParam: pending.lParam,
                    time: pending.time, ptX: pending.ptX, ptY: pending.ptY,
                    keyStatePacked: pending.keyStatePacked,
                    extraInfo: pending.extraInfo,
                };
                this.trackDequeued(msg, callerThreadId);
                return msg;
            }
        }

        // 5. USER synthesizes WM_TIMER only when no higher-priority message is ready.
        if (this.timerPending.size > 0 && (noFilter || (WM_TIMER >= msgMin && WM_TIMER <= msgMax))) {
            for (const [key, entry] of this.timerPending) {
                const pending = entry.pending;
                if (callerThreadId > 0 && pending.targetThreadId > 0
                    && pending.targetThreadId !== callerThreadId) {
                    continue;
                }
                this.timerPending.delete(key);
                const msg: Message = {
                    hwnd: entry.hwnd,
                    message: WM_TIMER,
                    generatedTimer: true,
                    timerEpoch: pending.timerEpoch,
                    wParam: pending.wParam,
                    lParam: pending.lParam,
                    time: pending.time,
                    ptX: pending.ptX,
                    ptY: pending.ptY,
                    targetThreadId: pending.targetThreadId,
                    keyStatePacked: pending.keyStatePacked,
                    extraInfo: pending.extraInfo,
                };
                this.trackDequeued(msg, callerThreadId);
                return msg;
            }
        }

        return null;
    }

    peek(msgMin = 0, msgMax = 0, callerThreadId = 0): Message | null {
        const noFilter = msgMin === 0 && msgMax === 0;

        const queued = (noFilter
            ? this.postedQueue.peek(callerThreadId)
            : this.postedQueue.peekFiltered(msgMin, msgMax, callerThreadId))
            ?? markHardwareMouse(noFilter
                ? this.inputQueue.peek(callerThreadId)
                : this.inputQueue.peekFiltered(msgMin, msgMax, callerThreadId, this.classifyMouse(msgMin, msgMax, true)));
        if (queued) {
            return queued.hitPending ? queued : this.applyHit(queued, false);
        }
        if (this.lastMouseMove.size > 0 && (noFilter || WM_MOUSEMOVE >= msgMin && WM_MOUSEMOVE <= msgMax || this.moveMayMatch(msgMin, msgMax))) {
            this.noteMovesSeen(callerThreadId);
            for (const [hwnd, pending] of this.lastMouseMove) {
                if (callerThreadId > 0 && pending.targetThreadId > 0
                    && pending.targetThreadId !== callerThreadId) {
                    continue;
                }
                const hardware = !!(pending.hardwareMouse ?? this.moveSetCursor.has(hwnd));
                const verdict = noFilter ? 1 : this.classifyMouse(msgMin, msgMax, hardware)(hwnd, WM_MOUSEMOVE, pending);
                if (verdict === 0) continue;
                return this.applyHit({
                    hwnd,
                    message: WM_MOUSEMOVE,
                    wParam: pending.wParam,
                    lParam: pending.lParam,
                    time: pending.time,
                    ptX: pending.ptX,
                    ptY: pending.ptY,
                    keyStatePacked: pending.keyStatePacked,
                    extraInfo: pending.extraInfo,
                    mouseEntry: pending,
                    hardwareMouse: pending.hardwareMouse ?? this.moveSetCursor.has(hwnd),
                    ...(verdict === 2 ? { hitPending: true } : {}),
                }, false);
            }
        }
        const quit = this.quitMessage(callerThreadId, false);
        if (quit) return quit;
        if (this.paintPending.size > 0 && (noFilter || (WM_PAINT >= msgMin && WM_PAINT <= msgMax))) {
            for (const [hwnd, pending] of this.paintPending) {
                if (callerThreadId > 0 && pending.targetThreadId > 0
                    && pending.targetThreadId !== callerThreadId) continue;
                return {
                    hwnd, message: WM_PAINT,
                    wParam: pending.wParam, lParam: pending.lParam,
                    time: pending.time, ptX: pending.ptX, ptY: pending.ptY,
                    keyStatePacked: pending.keyStatePacked,
                    extraInfo: pending.extraInfo,
                };
            }
        }
        if (this.timerPending.size > 0 && (noFilter || (WM_TIMER >= msgMin && WM_TIMER <= msgMax))) {
            for (const entry of this.timerPending.values()) {
                const pending = entry.pending;
                if (callerThreadId > 0 && pending.targetThreadId > 0
                    && pending.targetThreadId !== callerThreadId) {
                    continue;
                }
                entry.materialized = true;
                return {
                    hwnd: entry.hwnd,
                    message: WM_TIMER,
                    generatedTimer: true,
                    timerEpoch: pending.timerEpoch,
                    wParam: pending.wParam,
                    lParam: pending.lParam,
                    time: pending.time,
                    ptX: pending.ptX,
                    ptY: pending.ptY,
                    targetThreadId: pending.targetThreadId,
                    keyStatePacked: pending.keyStatePacked,
                    extraInfo: pending.extraInfo,
                };
            }
        }
        return null;
    }

    hasMessages(msgMin = 0, msgMax = 0, callerThreadId = 0): boolean {
        const noFilter = msgMin === 0 && msgMax === 0;
        if (this.postedQueue.hasFiltered(msgMin, msgMax, callerThreadId)) return true;
        if (this.inputQueue.hasFiltered(msgMin, msgMax, callerThreadId, this.classifyMouse(msgMin, msgMax, true))) return true;
        if (this.lastMouseMove.size > 0 && (noFilter || WM_MOUSEMOVE >= msgMin && WM_MOUSEMOVE <= msgMax || this.moveMayMatch(msgMin, msgMax))) {
            for (const [hwnd, pending] of this.lastMouseMove) {
                const verdict = noFilter ? 1 : this.classifyMouse(msgMin, msgMax, !!(pending.hardwareMouse ?? this.moveSetCursor.has(hwnd)))(hwnd, WM_MOUSEMOVE, pending);
                if (verdict === 0) continue;
                if (callerThreadId === 0 || pending.targetThreadId === 0 || pending.targetThreadId === callerThreadId) {
                    return true;
                }
            }
        }
        if (this.timerPending.size > 0 && (noFilter || (WM_TIMER >= msgMin && WM_TIMER <= msgMax))) {
            for (const entry of this.timerPending.values()) {
                const pending = entry.pending;
                if (callerThreadId === 0 || pending.targetThreadId === 0 || pending.targetThreadId === callerThreadId) {
                    return true;
                }
            }
        }
        if (this.paintPending.size > 0 && (noFilter || (WM_PAINT >= msgMin && WM_PAINT <= msgMax))) {
            for (const pending of this.paintPending.values()) {
                if (callerThreadId === 0 || pending.targetThreadId === 0 || pending.targetThreadId === callerThreadId) {
                    return true;
                }
            }
        }
        return false;
    }

    /** True when someone is blocking in waitForMessage (e.g. GetMessage). */
    hasWaiters(): boolean {
        return this.waiters.length > 0;
    }

    /** Threads currently parked in waitForMessage (0 = an untagged caller). */
    waiterThreadIds(): number[] {
        const ids: number[] = [];
        for (const w of this.waiters) if (!w.settled) ids.push(w.threadId);
        return ids;
    }

    waitForMessage(callerThreadId = 0, msgMin = 0, msgMax = 0): Promise<Message> {
        // Check all sources: discrete input, coalesced mouse moves, pending paint.
        // GetMessageW processes one message per call then returns to frame work —
        // no tight-spin risk from draining coalesced mouse moves here.
        const msg = this.dequeue(msgMin, msgMax, callerThreadId);
        if (msg) {
            return Promise.resolve(msg);
        }

        // Force-poll input once before blocking — flushes any pending raw input
        // into the queue so GetMessage/WaitMessage sees it immediately.
        // Only poll once (not in a loop) to avoid WM_MOUSEMOVE spin.
        if (this.inputPollCallback) {
            this.inputPollCallback();
            const afterPoll = this.dequeue(msgMin, msgMax, callerThreadId);
            if (afterPoll) {
                return Promise.resolve(afterPoll);
            }
        }

        // Truly empty — register waiter with 4ms timeout.
        // InputManager's setInterval polling will call enqueue→drainWaiters for
        // real input events (keys, clicks). Timeout returns WM_NULL as idle signal.
        const parkStart = performance.now();
        return new Promise(resolve => {
            const waiterObj = {
                settled: false,
                threadId: callerThreadId,
                msgMin,
                msgMax,
                deliver: (msg: Message) => {
                    if (waiterObj.settled) return;
                    waiterObj.settled = true;
                    clearTimeout(timeoutId);
                    this.recordWake('deliver', msg.message, parkStart);
                    resolve(msg);
                },
            };

            const timeoutId = setTimeout(() => {
                if (waiterObj.settled) return;
                waiterObj.settled = true;
                // Remove from waiters
                const idx = this.waiters.indexOf(waiterObj);
                if (idx >= 0) {
                    this.waiters.splice(idx, 1);
                }
                // On timeout, deliver any coalesced mouse move or paint
                const pending = this.dequeue(msgMin, msgMax, callerThreadId);
                if (pending) {
                    this.recordWake('timeout-pending', pending.message, parkStart);
                    resolve(pending);
                } else {
                    // Nothing at all — return WM_NULL as idle signal
                    this.recordWake('null', 0x0000, parkStart);
                    resolve({
                        hwnd: 0,
                        message: 0x0000, // WM_NULL
                        wParam: 0,
                        lParam: 0,
                        time: TimeService.getInstance().guestTickMs() | 0,
                        ptX: 0,
                        ptY: 0
                    });
                }
            }, 4); // 4ms timeout — browser setTimeout floor; faster coalesced delivery

            this.waiters.push(waiterObj);
        });
    }

    /**
     * Wake up all waiting message handlers with WM_NULL
     * Used when pausing the emulator to prevent blocking
     */
    wakeWaiters(): void {
        const wmNull: Message = {
            hwnd: 0,
            message: 0x0000, // WM_NULL
            wParam: 0,
            lParam: 0,
            time: TimeService.getInstance().guestTickMs() | 0,
            ptX: 0,
            ptY: 0
        };

        // Resolve all waiters with WM_NULL
        const waiters = this.waiters.slice(); // Copy array to avoid modification during iteration
        this.waiters = [];
        for (const waiter of waiters) {
            waiter.deliver(wmNull);
        }
    }

    /**
     * Remove all queued/coalesced messages for a destroyed window.
     */
    removeWindow(hwnd: number): void {
        this.lastMouseMove.delete(hwnd);
        this.moveSeq.delete(hwnd);
        this.moveSetCursor.delete(hwnd);
        this.paintPending.delete(hwnd);
        for (const [key, entry] of this.timerPending) {
            if (entry.hwnd === (hwnd >>> 0)) this.timerPending.delete(key);
        }
        // Drain each FIFO for this hwnd by dequeuing all and re-enqueuing non-matching
        // This is O(n) but only called on window destruction, not a hot path
        for (const queue of [this.postedQueue, this.inputQueue]) {
            const kept: Message[] = [];
            let msg: Message | null;
            while ((msg = queue.dequeue()) !== null) {
                if (msg.hwnd !== hwnd) {
                    kept.push(msg);
                }
            }
            for (const m of kept) {
                queue.enqueue(m.hwnd, m.message, m.wParam, m.lParam, m.time, m.ptX, m.ptY, m.targetThreadId ?? 0, m.keyStatePacked, m.extraInfo ?? 0, m.mouseEntry);
            }
        }
    }

    removePosted(match: (msg: Message) => boolean): number {
        const kept: Message[] = [];
        let removed = 0;
        let msg: Message | null;
        while ((msg = this.postedQueue.dequeue()) !== null) {
            if (match(msg)) removed++;
            else kept.push(msg);
        }
        for (const m of kept) {
            this.postedQueue.enqueue(m.hwnd, m.message, m.wParam, m.lParam, m.time, m.ptX, m.ptY, m.targetThreadId ?? 0, m.keyStatePacked, m.extraInfo ?? 0, m.mouseEntry);
        }
        return removed;
    }

    /** Put a removed mouse move back as the pending one, unless a newer move replaced it. */
    restorePendingMouseMove(msg: Message): void {
        if (this.lastMouseMove.has(msg.hwnd)) return;
        this.lastMouseMove.set(msg.hwnd, {
            wParam: msg.wParam,
            lParam: msg.lParam,
            time: msg.time,
            ptX: msg.ptX,
            ptY: msg.ptY,
            targetThreadId: msg.targetThreadId ?? 0,
            keyStatePacked: msg.keyStatePacked,
            extraInfo: msg.extraInfo,
        });
    }

    clearPaint(hwnd: number): boolean {
        return this.paintPending.delete(hwnd);
    }

    clear(): void {
        while (this.postedQueue.dequeue()) {
            // drain
        }
        while (this.inputQueue.dequeue()) {
            // drain
        }
        this.lastMouseMove.clear();
        this.moveSeq.clear();
        this.seenMoveSeq.clear();
        this.moveSetCursor.clear();
        this.timerPending.clear();
        this.paintPending.clear();
        this.waiters = []; // Clear any pending waiters
    }

    private drainWaiters(): void {
        // Purge stale waiters first (already resolved by timeout)
        while (this.waiters.length > 0 && this.waiters[0].settled) {
            this.waiters.shift();
        }
        // Deliver messages to live waiters, respecting thread targeting
        let i = 0;
        while (i < this.waiters.length) {
            const waiter = this.waiters[i];
            if (waiter.settled) { this.waiters.splice(i, 1); continue; }
            const msg = this.dequeue(waiter.msgMin, waiter.msgMax, waiter.threadId);
            if (msg) {
                this.waiters.splice(i, 1);
                waiter.deliver(msg);
            } else {
                // No message available for this waiter's thread — skip
                i++;
            }
        }
    }
}
