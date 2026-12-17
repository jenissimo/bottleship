import { describe, expect, test } from "bun:test";
import { MessageQueue } from "../../src/worker/runtime/windowing/message-queue";

const WM_SETCURSOR = 0x0020;
const WM_MOUSEMOVE = 0x0200;
const WM_KEYDOWN = 0x0100;
const HTCLIENT = 1;
const HWND = 0x10001;

describe("a mouse move that carries WM_SETCURSOR is visible before retrieval", () => {
    test("the pending move reports its WM_SETCURSOR until it is retrieved", () => {
        const q = new MessageQueue();
        q.enqueue(HWND, WM_SETCURSOR, HWND, (HTCLIENT | (WM_MOUSEMOVE << 16)) >>> 0);
        q.enqueue(HWND, WM_MOUSEMOVE, 0, 0x00100010);
        expect(q.hasPendingMoveSetCursor()).toBe(true);
        expect(q.hasPendingMoveSetCursor(WM_MOUSEMOVE, WM_MOUSEMOVE)).toBe(true);
        expect(q.hasPendingMoveSetCursor(WM_KEYDOWN, WM_KEYDOWN)).toBe(false);
        const msg = q.dequeue();
        expect(msg?.message).toBe(WM_MOUSEMOVE);
        expect(msg?.sentSetCursor).toBeDefined();
        expect(q.hasPendingMoveSetCursor()).toBe(false);
    });

    test("negative control: a plain mouse move has nothing to send", () => {
        const q = new MessageQueue();
        q.enqueue(HWND, WM_MOUSEMOVE, 0, 0x00100010);
        expect(q.hasPendingMoveSetCursor()).toBe(false);
    });
});

test("posted clicks and hardware clicks retain distinct retrieval semantics", () => {
    const queue = new MessageQueue();
    const click = 0x0201;
    queue.enqueue(HWND, click, 1, 0x00020001, 11, 12, 5);
    queue.enqueue(HWND, click, 1, 0x00040003, 13, 14, 5, undefined, 0, true, 0, true);
    expect(queue.peek(click, click, 5)?.hardwareMouse).toBeUndefined();
    expect(queue.dequeue(click, click, 5)?.hardwareMouse).toBeUndefined();
    expect(queue.peek(click, click, 6)).toBeNull();
    expect(queue.peek(click, click, 5)).toMatchObject({ hardwareMouse: true, ptX: 13, ptY: 14 });
    expect(queue.dequeue(click, click, 5)).toMatchObject({ hardwareMouse: true, ptX: 13, ptY: 14 });
});
