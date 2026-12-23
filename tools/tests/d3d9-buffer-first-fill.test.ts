/**
 * The first fill of a D3D9 vertex/index buffer. A new buffer is dirty in full, so its first
 * upload is the whole guest allocation even when the title passed a SizeToLock shorter than what
 * it wrote. SizeToLock narrows the updates after that.
 *
 * Checked on both sides of the split device: the front, which reads guest memory at Unlock, and
 * the render twin, which only ever sees the bytes the front captured.
 */
import { describe, expect, test } from "bun:test";
import { D3D9Device } from "../../src/worker/backends/webgpu/d3d9/d3d9-device";
import { IndexBufferStore, VertexBufferStore } from "../../src/worker/backends/webgpu/d3d9/d3d9-resources";

const PTR = 0x9000, BASE = 0x1000, SIZE = 200;
const POOLS = { DEFAULT: 0, MANAGED: 1 };

type Store = VertexBufferStore | IndexBufferStore;
type Kind = "vertex" | "index";

const newStore = (kind: Kind, capacity = 4): Store =>
    kind === "vertex" ? new VertexBufferStore(capacity) : new IndexBufferStore(capacity);

const pattern = (seed: number) => Uint8Array.from({ length: SIZE }, (_, i) => (i * 7 + seed) & 0xff);

/** A front and its twin with only what the buffer capture path touches. */
function splitPair(kind: Kind, pool: number) {
    const guest = new Uint8Array(BASE + SIZE + 64);
    const make = (memory: Uint8Array | null) => {
        const store = newStore(kind);
        const index = store.create(PTR, SIZE, 0, BASE, pool);
        const device = Object.create(D3D9Device.prototype);
        Object.defineProperty(device, kind === "vertex" ? "vertexBuffers" : "indexBuffers", { value: store });
        Object.defineProperty(device, "memory", {
            get() { if (!memory) throw new Error("the twin read guest memory"); return memory; },
        });
        return { store, index, device };
    };
    const front = make(guest), twin = make(null);
    const [capture, apply] = kind === "vertex"
        ? ["captureLockedVertexBytes", "unlockVertexBufferBytes"]
        : ["captureLockedIndexBytes", "unlockIndexBufferBytes"];
    /** Lock(offset, size), the guest's writes, Unlock; the twin replays both calls. */
    const fill = (offset: number, size: number, write: (ptr: number) => void) => {
        const ptr = front.store.lock(front.index, offset, size);
        twin.store.lock(twin.index, offset, size);
        write(ptr);
        const captured = (front.device[capture](PTR) as Uint8Array).slice();
        front.store.unlock(front.index, guest);
        twin.device[apply](PTR, captured);
        return { ptr, captured: captured.length };
    };
    return { guest, front, twin, fill };
}

for (const kind of ["vertex", "index"] as const) {
    describe(`${kind} buffer first fill`, () => {
        for (const [poolName, pool] of Object.entries(POOLS)) {
            test(`${poolName}: bytes written past a short SizeToLock reach both devices`, () => {
                const { guest, front, twin, fill } = splitPair(kind, pool);
                const bytes = pattern(3);
                const { ptr } = fill(0, SIZE / 20, (at) => guest.set(bytes, at));

                expect(ptr).toBe(BASE);
                for (const side of [front, twin]) {
                    expect(side.store.getData(side.index)).toEqual(bytes);
                    expect([side.store.getDirtyStart(side.index), side.store.getDirtyEnd(side.index)]).toEqual([0, SIZE]);
                }
            });
        }

        test("a first lock in the middle still answers its own address and takes the bytes before it", () => {
            const { guest, front, twin, fill } = splitPair(kind, POOLS.MANAGED);
            const bytes = pattern(5);
            const { ptr } = fill(64, 16, (at) => guest.set(bytes, at - 64));

            expect(ptr).toBe(BASE + 64);
            expect(front.store.getData(front.index)).toEqual(bytes);
            expect(twin.store.getData(twin.index)).toEqual(bytes);
        });

        test("later locks take their own range only", () => {
            const { guest, front, twin, fill } = splitPair(kind, POOLS.MANAGED);
            const bytes = pattern(9);
            fill(0, SIZE, (at) => guest.set(bytes, at));
            for (const side of [front, twin]) side.store.setDirty(side.index, false);

            const { captured } = fill(40, 8, (at) => guest.fill(0xee, at, at + 8));

            const expected = bytes.slice();
            expected.fill(0xee, 40, 48);
            expect(captured).toBe(8);
            for (const side of [front, twin]) {
                expect(side.store.getData(side.index)).toEqual(expected);
                expect([side.store.getDirtyStart(side.index), side.store.getDirtyEnd(side.index)]).toEqual([40, 48]);
            }
        });

        test("a recycled slot and a grown store keep the rule per buffer", () => {
            const store = newStore(kind, 1);
            const guest = new Uint8Array(BASE + SIZE);
            const cycle = (handle: number) => {
                const index = store.getIndex(handle)!;
                store.lock(index, 0, 4);
                const taken = store.lockedRange(index)!.size;
                store.unlock(index, guest);
                return taken;
            };
            store.create(1, SIZE, 0, BASE);
            expect(cycle(1)).toBe(SIZE);
            store.create(2, SIZE, 0, BASE);        // grows
            expect([cycle(1), cycle(2)]).toEqual([4, SIZE]);
            store.release(1);
            store.create(3, SIZE, 0, BASE);        // reuses slot 0
            expect([cycle(3), cycle(2)]).toEqual([SIZE, 4]);
        });
    });
}
