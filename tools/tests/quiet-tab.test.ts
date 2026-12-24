import { describe, expect, test } from "bun:test";
import { isQuietTab, silenceContext, virtualizePointerLock } from "../../src/harness/quiet-tab";

function page(activated: boolean) {
    const doc = new EventTarget() as unknown as Document;
    const prototype = {} as Element;
    const events: string[] = [];
    for (const type of ["pointerlockchange", "pointerlockerror"]) {
        doc.addEventListener(type, () => events.push(`${type}:${doc.pointerLockElement ? "locked" : "free"}`));
    }
    const state = { activated };
    virtualizePointerLock(doc, prototype, () => state.activated);
    return { doc, events, state, canvas: Object.create(prototype) as Element };
}

describe("quiet tab", () => {
    test("only a tab with a session name is quiet", () => {
        expect(isQuietTab("?game=dev&bs=alpha")).toBe(true);
        expect(isQuietTab("?game=dev")).toBe(false);
        expect(isQuietTab("?game=dev&bs=")).toBe(false);
        expect(isQuietTab()).toBe(false);
    });

    test("a lock is reported to the page and released again", async () => {
        const { doc, events, canvas } = page(true);
        await canvas.requestPointerLock();
        expect(doc.pointerLockElement).toBe(canvas);
        doc.exitPointerLock();
        expect(doc.pointerLockElement).toBeNull();
        await new Promise((r) => setTimeout(r, 0));
        expect(events).toEqual(["pointerlockchange:locked", "pointerlockchange:free"]);
    });

    test("without a gesture the first lock is refused, a lock after the page's own release is not", async () => {
        const { doc, events, state, canvas } = page(false);
        await expect(canvas.requestPointerLock()).rejects.toThrow("gesture");
        expect(doc.pointerLockElement).toBeNull();
        expect(events).toEqual(["pointerlockerror:free"]);
        state.activated = true;
        await canvas.requestPointerLock();
        doc.exitPointerLock();
        state.activated = false;
        await canvas.requestPointerLock();
        expect(doc.pointerLockElement).toBe(canvas);
    });

    test("the audio context gets a silent sink, and a browser without one is left alone", () => {
        const sinks: unknown[] = [];
        silenceContext({ setSinkId: async (sink: unknown) => { sinks.push(sink); } } as unknown as AudioContext);
        expect(sinks).toEqual([{ type: "none" }]);
        expect(() => silenceContext({} as AudioContext)).not.toThrow();
    });
});
