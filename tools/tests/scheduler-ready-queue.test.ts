import { expect, test } from "bun:test";
import { ReadyQueue } from "../../src/worker/core/scheduler/ready-queue";
import { isValidThreadPriority, NORMAL_PRIORITY_CLASS } from "../../src/worker/core/scheduler/thread-priority";

test("ready selection applies live eligibility, dispatch floor and FIFO ties", () => {
    const entries = [{ id: 0, priority: 8 }, { id: 1, priority: 10 }, { id: 2, priority: 10 }];
    const blocked = new Set<number>();
    const ready = new ReadyQueue<(typeof entries)[number]>(
        id => blocked.has(id) ? undefined : entries[id], t => t.priority);
    for (const { id } of entries) expect(ready.enqueue(id)).toBe(true);
    expect(ready.enqueue(2)).toBe(false);
    expect(ready.pick()?.id).toBe(1);
    expect(ready.pick(1, 10)?.id).toBe(2);
    expect(ready.pick(undefined, 0, false)?.id).toBe(0);
    ready.enqueue(2, true);
    expect(ready.ids).toEqual([2, 0, 1]);
    expect(ready.pick()?.id).toBe(2);
    blocked.add(2);
    expect(ready.hasPeer(9, 1)).toBe(false);
    expect(ready.hasPeer(8, 1)).toBe(true);
    entries[0].priority = 12;
    expect(ready.pick()?.id).toBe(0);
    expect(ready.remove(0)).toBe(true);
    expect(ready.remove(0)).toBe(false);
    expect(ready.pick(1, 12)?.id).toBe(1);
    blocked.add(1);
    expect(ready.pick()).toBeNull();
});

test("thread priority adjustments cover the normal and realtime bands and their two special values", () => {
    const valid = (cls: number) => Array.from({ length: 33 }, (_, i) => i - 16).filter(n => isValidThreadPriority(cls, n));
    expect(valid(NORMAL_PRIORITY_CLASS)).toEqual([-15, -2, -1, 0, 1, 2, 15]);
    expect(valid(0x100)).toEqual([-15, -7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 15]);
});
