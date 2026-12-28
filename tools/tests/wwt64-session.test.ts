import { describe, expect, spyOn, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Win64Process } from "../../src/worker/wwt/win64/process";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { fixture, DIR, OPT, TEXT } from "./fixtures/amd64-pe";
import { GuestSessions } from "../../src/worker/core/guest-session";
import { formatGuestReport } from "../../src/guest-report";
import { TimeService } from "../../src/worker/runtime/time";

describe("guest session handoff", () => {
    test("a CPU-only guest sleeps during TLS attach and resumes after manual time advances", async () => {
        const { file, u64, u32 } = fixture();
        u64(OPT + 72, 0x100000n);
        u64(OPT + 24, 0x400000n);
        u64(DIR + 40, 0n);
        u64(0x448, 0n);
        u64(0x468, 0n);
        file.set(Buffer.from("kernel32.dll\0"), 0x480);
        file.set(Buffer.from("Sleep\0"), 0x4a2);
        file.set([0xb8, 37, 0, 0, 0, 0xc3], TEXT + 0x10);
        u32(DIR + 9 * 8, 0x3100);
        u32(DIR + 9 * 8 + 4, 40);
        for (const [i, rva] of [0x3140, 0x3144, 0x3148, 0x3150].entries()) {
            u64(0x500 + 8 * i, 0x400000n + BigInt(rva));
        }
        u64(0x550, 0x401060n);
        file.set([0xb9, 15, 0, 0, 0, 0xff, 0x25, 0xf5, 0x1f, 0, 0], TEXT + 0x60); // tail call Sleep(15)

        const clock = new TimeService();
        clock.enableVirtualTime();
        clock.setManualTime(800);
        const tasks: Array<() => void> = [];
        const host = globalThis as { scheduler?: unknown };
        const scheduler = host.scheduler;
        const system = Object.create(System.getInstance()) as System;
        const guests = new GuestSessions<ReturnType<Win64Process["status"]>>({
            currentThreadId: () => 1, pause() {}, resume() {},
        });
        let resolveExit!: (payload: Record<string, unknown>) => void;
        const exit = new Promise<Record<string, unknown>>(resolve => { resolveExit = resolve; });
        Object.assign(system, { guests, executablePath: "C:\\clock.exe", postProcessExitWhenDurable: resolveExit });
        const time = spyOn(TimeService, "getInstance").mockReturnValue(clock);
        const compiler = spyOn(WwtCompiler, "load").mockImplementation(async (url, target) =>
            WwtCompiler.fromBytes(await Bun.file("public" + url).arrayBuffer(), target));
        host.scheduler = { postTask(fn: () => void) { tasks.push(fn); return Promise.resolve(); } };
        const step = () => {
            expect(tasks).toHaveLength(1);
            tasks.shift()!();
        };
        try {
            const process = await Win64Process.load(system, file, 32);
            expect(clock.isVirtualTimeActive()).toBe(false);
            expect(guests.active.currentThreadId()).toBe(20);
            guests.active.resume();
            step();
            expect(process.status().threads.sleeps).toBe(1);
            expect(tasks).toHaveLength(0);
            clock.advanceByMs(14);
            step();
            expect(process.status().ended).toBe(false);
            expect(tasks).toHaveLength(0);
            guests.active.pause();
            clock.advanceByMs(1);
            expect(tasks).toHaveLength(0);
            guests.active.resume();
            step();
            expect(await exit).toEqual({ exitCode: 37, crashed: false });
            await guests.close();
            expect(clock.isVirtualTimeActive()).toBe(true);
            clock.advanceByMs(50);
            expect(tasks).toHaveLength(0);
        } finally {
            await guests.close();
            time.mockRestore();
            compiler.mockRestore();
            host.scheduler = scheduler;
        }
    });

    test("input, pause and stale work belong to one guest until its files have drained", async () => {
        const log: string[] = [];
        function guest(tid: number) {
            return {
                currentThreadId: () => tid,
                pause: () => log.push("pause " + tid),
                resume: () => log.push("resume " + tid),
            };
        }
        const sessions = new GuestSessions<{ rip: string }>(guest(1));
        const first = sessions.generation;
        let release!: () => void;
        const done = new Promise<void>(resolve => { release = resolve; });
        const amd64 = {
            ...guest(20),
            quit: { pending: () => null, consume: () => {} },
            status: () => ({ rip: "0x100000001" }),
            dispose: () => log.push("dispose"),
            drainFiles: () => { log.push("drain"); return done; },
        };
        sessions.active.pause();
        sessions.enter(amd64);
        const second = sessions.generation;
        expect(second).not.toBe(first);
        expect(sessions.active.currentThreadId()).toBe(20);
        sessions.active.resume();
        sessions.active.pause();
        const close = sessions.close();
        expect(sessions.close()).toBe(close);
        expect(sessions.generation).not.toBe(second);
        expect(sessions.active.currentThreadId()).toBe(20);
        expect(() => sessions.enter(amd64)).toThrow();
        release();
        await close;
        expect(sessions.amd64).toBeNull();
        expect(sessions.active.currentThreadId()).toBe(1);
        sessions.active.resume();
        expect(log).toEqual(["pause 1", "resume 20", "pause 20", "dispose", "drain", "resume 1"]);
    });

    test("manual deadlines receive clock changes only while a session is attached", () => {
        const time = new TimeService();
        const wakes: number[] = [];
        const detach = time.onClockChange(() => wakes.push(time.nowMs()));
        time.setMode("manual", 120);
        time.advanceByMs(23);
        time.setManualTime(151);
        detach();
        time.advanceByMs(9);
        expect(wakes).toEqual([120, 143, 151]);
    });

    test("AMD64 faults keep full-width stack, PC, address and thread identity in the host report", () => {
        const text = formatGuestReport({
            reason: "exception", eip: 0, faultAddr: 0, lastThunk: "kernel32:GetCurrentThreadId",
            win64: {
                rip: "0x100040000", rsp: "0x200005678", faultAddress: "0x3456789ab", teb: "0x199990000", tid: 24,
                regs: { rax: "0x100000001" }, trace: { frames: [{ rip: "0x100041111", rsp: "0x200005689" }] },
                threads: { active: [{ tid: 24, pc: "0x100040000", blocked: false, suspended: 0 }] },
            },
        }, "test", true);
        for (const item of ["RIP=0x100040000", "RSP=0x200005678", "0x3456789ab", "T24", "0x100041111",
            "rax=0x100000001", "kernel32:GetCurrentThreadId"]) expect(text).toContain(item);
        expect(text).not.toContain("EIP=");
    });
});
