import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { videoEngine } from "../../src/video/video-engine";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import type { ThunkImplementation, ThunkResult } from "../../src/worker/core/thunking/thunk-dispatcher";
import { WinmmMci } from "../../src/worker/modules/winmm-mci";
import { TimeService } from "../../src/worker/runtime/time";

const NOTIFY = 1, WAIT = 2, TEST = 0x20, KEY = 0x100, HWND = 0x200, OFF = 0x400;
const PLAY = 0x806, BREAK = 0x811, MM_MCINOTIFY = 0x3b9;
const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function fixture() {
    const mem = new Uint8Array(0x2000);
    const view = new DataView(mem.buffer);
    let command = "";
    const messages: number[][] = [];
    const input = { down: 0, edge: 0, focus: 0 };
    const mci = new WinmmMci({
        readAnsiString: () => command, readWideString: () => command,
        writeAnsiString: () => true, writeWideString: () => true,
    });
    const api: Record<string, ThunkImplementation> = {};
    mci.registerExports(api);
    const send = (text: string, callback = 0, wide = false) => {
        command = text;
        return api[wide ? "mciSendStringW" : "mciSendStringA"]!({} as never, mem, [1, 0, 0, callback]);
    };
    const binary = (msg: number, flags: number, ptr = 0x100, id = 1) =>
        api.mciSendCommandA!({} as never, mem, [id, msg, flags, ptr]);
    const open = spyOn(videoEngine, "open").mockResolvedValue(7);
    const close = spyOn(videoEngine, "close").mockImplementation(() => {});
    const frame = spyOn(videoEngine, "doFrame").mockReturnValue(true);
    const spies = [
        open, close, frame,
        spyOn(videoEngine, "getInfo").mockReturnValue({
            width: 320, height: 240, fps: 25, frameCount: 1000, hasAudio: false, codecName: "synthetic",
        } as never),
        spyOn(videoEngine, "nextFrame").mockImplementation(() => {}),
        spyOn(videoEngine, "getFrameBgra").mockReturnValue(null),
        spyOn(Mem, "readUint32").mockImplementation(ptr => view.getUint32(ptr, true)),
        spyOn(TimeService.getInstance(), "advanceVirtualTime").mockImplementation(() => {}),
        spyOn(EmulatorConfig, "getInstance").mockReturnValue({ skipVideo: false } as EmulatorConfig),
        spyOn(System, "getInstance").mockReturnValue({
            fileSystem: {
                resolveRomMediaPath: () => "intro.avi", getFileSize: () => 1,
                openSync: () => ({}), readSync: () => new Uint8Array(1),
            },
            windowManager: {
                getFocusHwnd: () => input.focus,
                postMessage: (...args: number[]) => messages.push(args),
            },
            scheduler: { wakeMessageWaiters: () => {} },
            inputManager: {
                readKeyLevelFromSab: (vk: number) => input.down === vk,
                consumeKeyPressedSince: (vk: number) => {
                    if (input.edge !== vk) return false;
                    input.edge = 0;
                    return true;
                },
            },
            videoRouting: { openSession: () => {}, closeSession: () => {} },
        } as unknown as System),
    ];
    cleanup.push(() => {
        try { send("close all"); }
        finally { for (const spy of spies) spy.mockRestore(); }
    });
    expect(send('open "intro.avi" type avivideo alias movie')).toBe(0);
    return { send, binary, mci, view, input, messages, open, close, frame };
}

/** Observe an entire poll interval without leaving an unresolved wait on assertion failure. */
async function pending(result: Promise<ThunkResult>): Promise<boolean> {
    let done = false;
    result.then(() => { done = true; });
    await Bun.sleep(40);
    return !done;
}

describe("MCI_BREAK", () => {
    test("on 27 releases a waiting string play, preserving playback and its own notification", async () => {
        const { send, input, messages, close, mci } = fixture();
        expect(send("BrEaK movie ON 27 wait")).toBe(0);
        const play = send("play movie wait notify", 0x101) as Promise<ThunkResult>;
        input.down = 3;
        expect(await pending(play)).toBe(true);
        input.down = 27;
        expect(await pending(play)).toBe(false);
        expect(await play).toEqual({ value: 0, stackCleanup: 16 });
        expect(mci.executeString("status movie mode").value).toBe("playing");
        expect(messages).toEqual([]);
        expect(close).not.toHaveBeenCalled();
        expect(send("break movie off notify", 0x202, true)).toBe(0);
        expect(mci.executeString("status movie mode").value).toBe("playing");
        expect(send("stop movie")).toBe(0);
        expect(messages).toEqual([[0x202, MM_MCINOTIFY, 1, 1], [0x101, MM_MCINOTIFY, 4, 1]]);
        expect(close).toHaveBeenCalledTimes(1);
    });

    test("only the real EOF completes and notifies after a break", async () => {
        const { binary, mci, view, input, messages, close, frame } = fixture();
        view.setUint32(0x100, 0x12345, true);
        const play = binary(PLAY, WAIT | NOTIFY) as Promise<ThunkResult>;
        input.edge = 3;
        expect(await pending(play)).toBe(false);
        expect(messages).toEqual([]);
        const frames = frame.mock.calls.length;
        frame.mockReturnValue(false);
        await Bun.sleep(90);
        expect(frame.mock.calls.length).toBe(frames + 1);
        expect(mci.executeString("status movie mode").value).toBe("stopped");
        expect(messages).toEqual([[0x12345, MM_MCINOTIFY, 1, 1]]);
        expect(close.mock.calls).toEqual([[7]]);
    });

    test("default VK_CANCEL, off, test and a stale key on a subsequent wait", async () => {
        const { send, input, binary } = fixture();
        expect(send("break movie on 27 test")).toBe(0);
        const first = binary(PLAY, WAIT) as Promise<ThunkResult>;
        input.down = 27;
        expect(await pending(first)).toBe(true);
        input.down = 3;
        expect(await pending(first)).toBe(false);
        input.edge = 3;
        const second = send("play movie wait") as Promise<ThunkResult>;
        expect(await pending(second)).toBe(true);
        expect(binary(BREAK, OFF, 0)).toBe(0);
        input.edge = 3;
        expect(await pending(second)).toBe(true);
        expect(send("close movie")).toBe(0);
        expect(await pending(second)).toBe(false);
    });

    test("only flagged MCI_BREAK_PARMS fields apply, with focus checked during the wait", async () => {
        const { binary, input, view, messages } = fixture();
        view.setUint32(0x100, 0x999, true);
        view.setUint32(0x104, 113, true);
        view.setUint32(0x108, 0x10010, true);
        expect(binary(BREAK, KEY | HWND | WAIT)).toBe(0);
        const play = binary(PLAY, WAIT) as Promise<ThunkResult>;
        input.edge = 113;
        expect(await pending(play)).toBe(true);
        input.focus = 0x10010;
        expect(await pending(play)).toBe(true);
        input.edge = 113;
        expect(await pending(play)).toBe(false);
        expect(binary(BREAK, KEY | NOTIFY)).toBe(0);
        expect(messages).toEqual([[0x999, MM_MCINOTIFY, 1, 1]]);
        input.focus = 0;
        const next = binary(PLAY, WAIT) as Promise<ThunkResult>;
        input.edge = 113;
        expect(await pending(next)).toBe(false);
    });

    test("bad flags, device ids and malformed virtual keys fail without changing the binding", async () => {
        const { binary, send, input } = fixture();
        expect(send("break movie on 27", 0, true)).toBe(0);
        expect(send("break movie")).toBe(273);
        expect(send("break movie on")).toBe(312);
        expect(send("break movie on 11x")).toBe(270);
        expect(send("break movie on 283")).toBe(282);
        expect(send("break movie off on 12")).toBe(284);
        expect(send("break absent off")).toBe(263);
        expect(binary(BREAK, KEY, 0)).toBe(297);
        expect(binary(BREAK, KEY, 0x1ffc)).toBe(297);
        expect(binary(BREAK, KEY, 0x100, 99)).toBe(257);
        expect(binary(BREAK, HWND)).toBe(273);
        expect(binary(BREAK, OFF | KEY)).toBe(284);
        expect(binary(BREAK, OFF | TEST)).toBe(0);
        const play = send("play movie wait") as Promise<ThunkResult>;
        input.edge = 27;
        expect(await pending(play)).toBe(false);
    });

    test("break during open and immediate restart discard the stale decoder but keep the new one", async () => {
        const { open, close, input, send, mci } = fixture();
        let finish!: (handle: number) => void;
        open.mockImplementationOnce(() => new Promise<number>(resolve => { finish = resolve; }));
        const first = send("play movie wait") as Promise<ThunkResult>;
        input.edge = 3;
        expect(await pending(first)).toBe(false);
        expect(close).not.toHaveBeenCalled();
        const next = send("play movie wait") as Promise<ThunkResult>;
        finish(44);
        expect(await pending(next)).toBe(true);
        expect(close.mock.calls).toEqual([[44]]);
        expect(mci.executeString("status movie mode").value).toBe("playing");
        expect(send("close movie")).toBe(0);
        expect(await pending(next)).toBe(false);
        expect(close.mock.calls).toEqual([[44], [7]]);
    });

    test("a superseded wait returns independently of a new play, reset releases the new one", async () => {
        const { open, close, send, mci, messages } = fixture();
        let finish!: (handle: number) => void;
        open.mockImplementationOnce(() => new Promise<number>(resolve => { finish = resolve; }));
        const first = send("play movie wait notify", 0x111) as Promise<ThunkResult>;
        const second = send("play movie wait notify", 0x222) as Promise<ThunkResult>;
        expect(await pending(first)).toBe(false);
        expect(await pending(second)).toBe(true);
        mci.reset();
        finish(44);
        expect(await pending(second)).toBe(false);
        expect(close.mock.calls).toEqual([[7], [44]]);
        expect(messages).toEqual([[0x111, MM_MCINOTIFY, 4, 1]]);
    });
});
