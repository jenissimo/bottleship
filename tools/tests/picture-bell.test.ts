/** The render client hands the bell of the running CPU to the render worker, and takes it as heard when a message comes. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { LogCategory } from "../../src/worker/core/logger";
import { SplitRenderClient } from "../../src/worker/render/split/render-client";
import { PictureBell, PictureBellRope, sharedNow } from "../../src/worker/render/split/picture-bell";

const PREEMPT_AT = 64;
const flags = globalThis as { __noPictureBell?: boolean };
const realWorker = globalThis.Worker;
let sent: Array<{ type: string; line?: PictureBell["line"] | null }> = [];
let cpu: { pictureBell?: PictureBell };
let restore: () => void;

const newBell = () => new PictureBell(new SharedArrayBuffer(128), PREEMPT_AT);
const lines = () => sent.filter(message => message.type === "pictureBell").map(message => message.line);

beforeEach(() => {
    sent = [];
    cpu = { pictureBell: newBell() };
    const spy = spyOn(System, "getInstance").mockReturnValue({
        process: { v86: { get cpu() { return cpu; } } }, services: { render: { getBackend: () => null } },
    } as unknown as System);
    globalThis.Worker = class { postMessage(message: { type: string }) { sent.push(message); } terminate() {} } as never;
    restore = () => { spy.mockRestore(); globalThis.Worker = realWorker; delete flags.__noPictureBell; };
});
afterEach(() => restore());

test("the render worker gets the bell of each CPU once", () => {
    const client = new SplitRenderClient({} as never, { kind: "opengl", label: "OpenGL", logCategory: LogCategory.SYSTEM, packetOnly: true });
    const packet = () => { void client.packet("opengl", 1, {}); };
    packet();
    packet();
    expect(lines()).toEqual([cpu.pictureBell!.line]);

    const next = cpu.pictureBell = newBell();
    packet();
    expect(lines().at(-1)).toBe(next.line);
    flags.__noPictureBell = true;
    packet();
    packet();
    expect(lines().slice(2)).toEqual([null]);
});

test("a picture whose message was read rings no more, whichever came first", () => {
    const client = new SplitRenderClient({} as never, { kind: "opengl", label: "OpenGL", logCategory: LogCategory.SYSTEM, packetOnly: true });
    void client.packet("opengl", 1, {});
    const bell = cpu.pictureBell!, rope = new PictureBellRope(bell.line), words = new Uint32Array(bell.line.memory);
    words[PREEMPT_AT >>> 2] = 1234;
    expect(bell.rung).toBe(false);
    rope.ring(7);
    expect(bell.rung).toBe(true);
    expect(words[PREEMPT_AT >>> 2]).toBe(0);

    const { worker } = client as unknown as { worker: { onmessage(event: { data: unknown }): void } };
    worker.onmessage({ data: { type: "reply", id: 1, value: null } });
    expect(bell.rung).toBe(true);
    worker.onmessage({ data: { type: "reply", id: 1, value: null, picture: { number: 7, finishedAt: sharedNow() - 3 } } });
    expect(bell.rung).toBe(false);
    worker.onmessage({ data: { type: "reply", id: 2, value: null, picture: { number: 8, finishedAt: sharedNow() - 3 } } });
    rope.ring(8);
    expect(bell.rung).toBe(false);
    rope.ring(9);
    expect(bell.rung).toBe(true);
    bell.hear();
    expect(bell.rung).toBe(false);
    const { count, p50 } = client.pictureWaits.summary(true);
    expect(count).toBe(2);
    expect(p50!).toBeGreaterThanOrEqual(2.9);
    expect(client.pictureWaits.summary(false)).toEqual({ count: 0, p50: null, p90: null, max: null });
});
