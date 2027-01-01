/**
 * Kernel handle values come back round once their handle is closed, as on NT, so a title that
 * opens and closes one per frame stays inside 0x30000-0x3FFFF. With all 16384 values of that range
 * open the next ones come from a second range: NT lets a process hold 2^24 handles.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { eventSlotForKernelHandle } from "../../src/worker/core/cpu/hypercall-event-mirror";
import { SyncObjectManager } from "../../src/worker/core/scheduler/sync-objects";
import { namedObjects } from "../../src/worker/modules/kernel32/named-objects";

const rp = SystemResourceProvider.getInstance();
const inKernelRange = (h: number) => h >= 0x30000 && h < 0x40000 && (h & 3) === 0;

describe("kernel handle values", () => {
    beforeEach(() => rp.cleanup());
    afterEach(() => rp.cleanup());

    test("open/close far past the range stays inside it, and each handle resolves to its object", () => {
        const open = rp.registerKernelObject({ kind: "event", id: "kept" });
        for (let i = 0; i < 40000; i++) {
            const obj = { kind: "event", id: i };
            const h = rp.registerKernelObject(obj);
            expect(inKernelRange(h)).toBe(true);
            expect(h).not.toBe(open);
            expect(rp.getKernelObject(h)).toBe(obj);
            rp.unregisterKernelObject(h);
        }
        expect((rp.getKernelObject(open) as { id: string }).id).toBe("kept");
    });

    test("events and mutexes have a place in the event table after thousands of other handles", () => {
        const values = new Set<number>();
        for (let i = 0; i < 40000; i++) {
            const file = rp.registerKernelObject({ kind: "file", id: i });
            if (i % 100 === 0) {
                const event = rp.registerKernelObject({ kind: i % 200 ? "mutex" : "event", id: i });
                expect(eventSlotForKernelHandle(event)).not.toBeNull();
                expect(event).not.toBe(file);
                expect(values.has(event)).toBe(false);
                values.add(event);
            }
            rp.unregisterKernelObject(file);
        }
        expect(values.size).toBe(400);
    });

    test("an open handle's value is never handed out again, and more than 65536 can be open", () => {
        const held = new Map<number, object>();
        for (let i = 0; i < 70000; i++) {
            const object = { kind: "event", id: i }, h = rp.registerKernelObject(object);
            expect(inKernelRange(h)).toBe(i < 16384);
            expect(h).toBeGreaterThan(0);
            expect(h & 3).toBe(0);
            expect(held.has(h)).toBe(false);
            held.set(h, object);
        }
        for (const [h, object] of held) expect(rp.getResource(h)?.resource).toBe(object);
        expect(rp.kernelHandleKinds()).toEqual({ event: 70000 });
        const freed = [...held.keys()][1234]!;
        rp.unregisterKernelObject(freed + 1);
        expect(inKernelRange(rp.registerKernelObject({ kind: "event" }))).toBe(false);
        expect(rp.getKernelObject(freed)).toBe(held.get(freed));
        rp.unregisterKernelObject(freed);
        expect(rp.getKernelObject(freed)).toBeNull();
        expect(rp.registerKernelObject({ kind: "event", id: "again" })).toBe(freed);
    });

    test("a child can hold an inherited value of either range, and no other", () => {
        for (let i = 0; i < 16384; i++) rp.registerKernelObject({ kind: "thread", id: i });
        const more = rp.registerKernelObject({ kind: "event" });
        rp.cleanup();
        const inherited = { kind: "event", id: "inherited" };
        expect(rp.registerKernelObjectAt(more, inherited)).toBe(true);
        expect(rp.registerKernelObjectAt(more, {})).toBe(false);
        expect(rp.registerKernelObjectAt(0x30000, inherited)).toBe(true);
        expect(rp.registerKernelObjectAt(0x40000, {})).toBe(false);
        expect(rp.registerKernelObjectAt(more + 1, {})).toBe(false);
        expect(rp.registerKernelObject({ kind: "event" })).toBe(0x30004);
        for (let i = 2; i < 16384; i++) rp.registerKernelObject({ kind: "thread", id: i });
        expect(rp.registerKernelObject({ kind: "event" })).toBe(more + 4);
        expect(rp.getKernelObject(more)).toBe(inherited);
    });

    test("a name does not outlive its handle, however often it was open", () => {
        const objects = new SyncObjectManager();
        for (const end of [() => objects.reset(), () => rp.cleanup()]) {
            const named = objects.createEvent(true, false);
            namedObjects.register("event", "Game is running", named);
            expect(namedObjects.acquire("event", "Game is running")).toBe(named);
            end();
            expect(namedObjects.isTaken("Game is running")).toBe(false);
            // The object that gets the value next is closed by its first CloseHandle.
            expect(namedObjects.releaseByHandle(named)).toBe("not-named");
        }
    });

    test("a restored table goes on where the saved one stopped", () => {
        const objects: object[] = [];
        for (let i = 0; i < 16390; i++) rp.registerKernelObject({ kind: "event", id: i });
        rp.unregisterKernelObject(0x30010);
        const saved = structuredClone(rp.captureState(obj => objects.push(obj as object) - 1));
        const next = [rp.registerKernelObject({ kind: "event" }), rp.registerKernelObject({ kind: "event" })];
        rp.cleanup();
        rp.restoreState(saved, ref => objects[ref]);
        expect([rp.registerKernelObject({ kind: "event" }), rp.registerKernelObject({ kind: "event" })]).toEqual(next);
        expect(next[0]).toBe(0x30010);
    });
});
