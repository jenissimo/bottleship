/** Messages sent to a window of another thread on both ABIs (src/worker/winapi/user32/sent-messages.ts and send-message.ts). */
import { afterEach, describe, expect, test } from "bun:test";
import { hasSentMessages, sentMessagesInFlight } from "../../src/worker/winapi/user32/sent-messages";
import { guestRigs, type Call, type GuestRig, type Peer, type Procedure, type Script } from "./helpers/both-abis";

const WM_USER = 0x400, WM_CLOSE = 0x10, WM_QUIT = 0x12, WM_SETTEXT = 0xc, HWND_BROADCAST = 0xffff, INFINITE = 0xffffffff;
const SMTO_BLOCK = 1, SMTO_ABORTIFHUNG = 2, SMTO_ERRORONEXIT = 0x20;
const SEND = 1, NOTIFY = 2, CALLBACK = 4, REPLIED = 8;
const QS_SENDMESSAGE = 0x40, QS_ALLINPUT = 0x4ff;
const ERROR_INVALID_WINDOW_HANDLE = 1400, ERROR_TIMEOUT = 1460, NOBODY = 0x7ffffff0;

describe("messages between threads on both ABIs", () => {
    for (const [abi, create] of guestRigs()) describe(abi, () => {
        let rig: GuestRig;
        const start = () => { rig = create(); };
        const me = () => rig.kernel.getCurrentThreadId();
        /** A window of `owner`, whose procedure hears the messages of the program. */
        function window(owner: Peer, procedure: Procedure): number {
            const hwnd = rig.window({ procedure: heard => heard.message >= WM_USER ? procedure(heard) : undefined });
            rig.windows.getWindow(hwnd)!.creatorThreadId = owner.id;
            return hwnd;
        }
        function* once(...call: Call): Script {
            return yield call;
        }
        /** A message loop. What GetMessage has returned ends up in `got`. */
        function* loop(got: number[] = []): Script {
            const at = rig.data(64);
            while (yield ["GetMessageA", at, 0, 0, 0]) {
                const message = rig.memory.u32(at + rig.memory.pointerSize);
                if (message >= WM_USER) got.push(message);
                yield ["DispatchMessageA", at];
            }
        }
        /** A thread that takes no messages before the event that comes with it is set. */
        function busy(then: Script = loop()): Peer & { release(): void } {
            const event = rig.call("CreateEventA", 0, 0, 0, 0);
            const peer = rig.thread((function* () {
                yield ["WaitForSingleObject", event, INFINITE];
                return yield* then;
            })());
            return { ...peer, release: () => { rig.call("SetEvent", event); } };
        }
        afterEach(() => {
            expect(sentMessagesInFlight()).toBe(false);
            for (const { hwnd } of rig.windows.getAllWindows()) rig.windows.destroyWindow(hwnd);
        });

        test("the thread of the window runs the procedure while it waits in GetMessage", async () => {
            start();
            const got: number[] = [], heard: number[][] = [], owner = rig.thread(loop(got));
            const hwnd = window(owner, ({ message, wParam, lParam }) => { heard.push([me(), message, wParam, lParam]); return 42; });
            await rig.settle();
            expect(await rig.thread(once("SendMessageA", hwnd, WM_USER, 1, 2)).result()).toBe(42);
            expect(heard).toEqual([[owner.id, WM_USER, 1, 2]]);
            // GetMessage goes on waiting, for a message of the queue.
            expect(got).toEqual([]);
            rig.call("PostMessageA", hwnd, WM_USER + 1, 3, 4);
            await rig.settle();
            expect(got).toEqual([WM_USER + 1]);
            expect(heard[1]).toEqual([owner.id, WM_USER + 1, 3, 4]);
        });

        test("PeekMessage runs it whatever its filter is, before the queue, and does not return it", async () => {
            start();
            const at = rig.data(64), order: unknown[] = [];
            const owner = busy((function* () {
                order.push(yield ["PeekMessageA", at, 0, WM_USER + 7, WM_USER + 7, 0]);
                order.push(yield ["PeekMessageA", at, 0, WM_USER, WM_USER, 1], rig.memory.u32(at + rig.memory.pointerSize));
            })());
            const hwnd = window(owner, ({ message }) => { order.push(`sent ${message - WM_USER}`); return 5; });
            rig.call("PostMessageA", hwnd, WM_USER, 0, 0);
            const sender = rig.thread(once("SendMessageW", hwnd, WM_USER + 1, 0, 0));
            expect(await sender.result()).toBeUndefined();
            expect(order).toEqual([]);
            owner.release();
            expect(await sender.result()).toBe(5);
            expect(order).toEqual(["sent 1", 0, 1, WM_USER]);
        });

        test("a message can take several others with it, and the procedure of each runs on its own thread", async () => {
            start();
            const order: [string, number][] = [];
            const owner = rig.thread(loop()), hwnd: number = window(owner, function* ({ wParam }) {
                order.push([`asked ${wParam}`, me()]);
                return wParam === 0 ? 1 : (yield ["SendMessageA", mine, WM_USER, wParam - 1, 0]) + 1;
            });
            const sender = rig.thread(once("SendMessageA", hwnd, WM_USER, 4, 0)), mine: number = window(sender, function* ({ wParam }) {
                order.push([`asked back ${wParam}`, me()]);
                return wParam === 0 ? 1 : (yield ["SendMessageA", hwnd, WM_USER, wParam - 1, 0]) + 1;
            });
            expect(await sender.result()).toBe(5);
            expect(order).toEqual([
                ["asked 4", owner.id], ["asked back 3", sender.id], ["asked 2", owner.id], ["asked back 1", sender.id], ["asked 0", owner.id],
            ]);
        });

        test("two threads can send to each other at the same time", async () => {
            start();
            const heard: number[] = [];
            const [a, b]: Peer[] = [0, 1].map(i => rig.thread((function* () {
                const answer = yield ["SendMessageA", hwnds[1 - i]!, WM_USER, 0, 0];
                // Who has its answer already does not look for more inside SendMessage.
                yield ["PeekMessageA", rig.data(64), 0, 0, 0, 0];
                return answer;
            })()));
            const hwnds: number[] = [a!, b!].map((owner, i) => window(owner, () => { heard.push(me()); return 10 + i; }));
            expect([await a!.result(), await b!.result()]).toEqual([11, 10]);
            expect(heard.sort()).toEqual([a!.id, b!.id].sort());
        });

        test("a window of the calling thread answers inside the call, and nobody waits", () => {
            start();
            const heard: number[][] = [];
            const hwnd = rig.window({ procedure: ({ message }) => { if (message >= WM_USER) heard.push([message, rig.call("InSendMessage"), rig.call("InSendMessageEx", 0), rig.call("ReplyMessage", 1)]); return message === WM_USER ? 7 : 1; } });
            const result = rig.data(8), after = rig.code(({ hwnd, message, wParam, lParam }) => { heard.push([hwnd, message, wParam, lParam]); });
            expect(rig.call("SendMessageA", hwnd, WM_USER, 0, 0)).toBe(7);
            expect(rig.call("SendMessageTimeoutW", hwnd, WM_USER, 0, 0, SMTO_ABORTIFHUNG, 0, result)).toBe(1);
            expect(rig.memory.u32(result)).toBe(7);
            expect(rig.call("SendNotifyMessageA", hwnd, WM_USER, 0, 0)).toBe(1);
            expect(rig.call("SendMessageCallbackW", hwnd, WM_USER, 0, 0, after, 99)).toBe(1);
            expect(heard).toEqual([[WM_USER, 0, 0, 0], [WM_USER, 0, 0, 0], [WM_USER, 0, 0, 0], [WM_USER, 0, 0, 0], [hwnd, WM_USER, 99, 7]]);
        });

        test("SendMessageTimeout gives up, and the message is gone", async () => {
            start();
            const heard: number[] = [], owner = busy(), hwnd = window(owner, ({ message }) => { heard.push(message); return 9; });
            const result = rig.data(8);
            expect(await rig.finish("SendMessageTimeoutA", hwnd, WM_USER, 0, 0, 0, 5, result)).toEqual({ result: 0, error: ERROR_TIMEOUT });
            expect(rig.memory.u32(result)).toBe(0);
            expect(hasSentMessages()).toBe(false);
            owner.release();
            await rig.settle();
            expect(heard).toEqual([]);
            expect((await rig.finish("SendMessageTimeoutA", hwnd, WM_USER + 1, 0, 0, 0, 60_000, result)).result).toBe(1);
            expect([heard, rig.memory.u32(result)]).toEqual([[WM_USER + 1], 9]);
        });

        test("an answer that comes too late reaches nobody", async () => {
            start();
            const gate = rig.call("CreateEventA", 0, 0, 0, 0), owner = rig.thread(loop()), done: number[] = [];
            let begun = false;
            const hwnd = window(owner, function* () { begun = true; done.push(yield ["WaitForSingleObject", gate, INFINITE]); return 3; });
            // On a busy machine the time can be over before the procedure has begun, and then the message is taken back.
            while (!begun) expect((await rig.finish("SendMessageTimeoutA", hwnd, WM_USER, 0, 0, 0, 5, 0)).error).toBe(ERROR_TIMEOUT);
            rig.call("SetEvent", gate);
            await rig.settle();
            expect(done).toEqual([0]);
        });

        for (const [flags, answered] of [[0, 1], [SMTO_BLOCK, 0]] as const) test(`the sender ${flags ? "hears nothing with SMTO_BLOCK" : "answers others while it waits"}`, async () => {
            start();
            const owner = rig.thread(loop()), hwnd = window(owner, function* () { return yield ["SendMessageA", mine, WM_USER, 0, 0]; });
            const result = rig.data(8), sender = rig.thread((function* () {
                const sent = yield ["SendMessageTimeoutA", hwnd, WM_USER, 0, 0, flags, flags ? 5 : 60_000, result];
                // Now the other one has its answer in any case.
                yield ["PeekMessageA", rig.data(64), 0, 0, 0, 1];
                return sent + 10;
            })()), mine: number = window(sender, () => 6);
            let sent: number | undefined;
            while ((sent = await sender.result()) === undefined) await new Promise(resolve => setTimeout(resolve, 1));
            expect([sent, rig.memory.u32(result)]).toEqual([10 + answered, answered * 6]);
            await rig.settle();
        });

        test("SendNotifyMessage does not wait, and its message still comes before the queue", async () => {
            start();
            const heard: number[][] = [], owner = busy(), hwnd = window(owner, ({ message }) => { heard.push([message, rig.call("InSendMessage"), rig.call("InSendMessageEx", 0)]); return 0; });
            rig.call("PostMessageA", hwnd, WM_USER, 0, 0);
            expect(rig.call("SendNotifyMessageW", hwnd, WM_USER + 1, 0, 0)).toBe(1);
            expect(heard).toEqual([]);
            owner.release();
            await rig.settle();
            expect(heard).toEqual([[WM_USER + 1, 0, NOTIFY], [WM_USER, 0, 0]]);
        });

        test("SendMessageCallback tells the sender the answer when it takes messages", async () => {
            start();
            const told: number[][] = [], states: number[] = [], owner = rig.thread(loop());
            const hwnd = window(owner, () => { states.push(rig.call("InSendMessageEx", 0)); return 77; });
            const after = rig.code(({ hwnd, message, wParam, lParam }) => { told.push([me(), hwnd, message, wParam, lParam]); });
            const gate = rig.call("CreateEventA", 0, 0, 0, 0), sender = rig.thread((function* () {
                const sent = yield ["SendMessageCallbackA", hwnd, WM_USER, 0, 0, after, 1234];
                yield ["WaitForSingleObject", gate, INFINITE];
                yield ["PeekMessageA", rig.data(64), 0, 0, 0, 1];
                return sent;
            })());
            await rig.settle();
            expect([states, told]).toEqual([[CALLBACK], []]);
            rig.call("SetEvent", gate);
            expect(await sender.result()).toBe(1);
            expect(told).toEqual([[sender.id, hwnd, WM_USER, 1234, 77]]);
        });

        test("ReplyMessage lets the sender go on before the procedure has finished", async () => {
            start();
            const gate = rig.call("CreateEventA", 0, 0, 0, 0), owner = rig.thread(loop()), seen: number[] = [];
            const hwnd = window(owner, function* () {
                seen.push(yield ["InSendMessage"], yield ["InSendMessageEx", 0], yield ["ReplyMessage", 21], yield ["ReplyMessage", 22]);
                seen.push(yield ["InSendMessage"], yield ["InSendMessageEx", 0]);
                yield ["WaitForSingleObject", gate, INFINITE];
                return 23;
            });
            expect(await rig.thread(once("SendMessageA", hwnd, WM_USER, 0, 0)).result()).toBe(21);
            expect(seen).toEqual([1, SEND, 1, 0, 0, SEND | REPLIED]);
            rig.call("SetEvent", gate);
            await rig.settle();
        });

        test("the end of the window is an answer too", async () => {
            start();
            const owner = busy((function* () { return yield ["DestroyWindow", hwnd]; })()), hwnd = window(owner, () => 8), result = rig.data(8);
            const plain = rig.thread(once("SendMessageA", hwnd, WM_USER, 0, 0));
            const timed = rig.thread(once("SendMessageTimeoutA", hwnd, WM_USER, 0, 0, 0, 60_000, result));
            const strict = rig.thread(once("SendMessageTimeoutA", hwnd, WM_USER, 0, 0, SMTO_ERRORONEXIT, 60_000, result));
            await rig.settle();
            owner.release();
            expect([await plain.result(), await timed.result(), await strict.result(), await owner.result()]).toEqual([0, 1, 0, 1]);
        });

        test("so is the end of its thread, before it takes the message and while it handles it", async () => {
            start();
            const never = rig.call("CreateEventA", 0, 0, 0, 0);
            for (const owner of [busy(), rig.thread(loop())]) {
                const hwnd = window(owner, function* () { yield ["WaitForSingleObject", never, INFINITE]; });
                const sender = rig.thread(once("SendMessageA", hwnd, WM_USER, 0, 0));
                expect(await sender.result()).toBeUndefined();
                rig.endThread(owner.id);
                expect(await sender.result()).toBe(0);
            }
        });

        test("a thread that ends takes back what nobody has heard yet, except for notifications", async () => {
            start();
            const heard: number[] = [], owner = busy(), hwnd = window(owner, ({ message }) => { heard.push(message); return 0; });
            const sender = rig.thread((function* () {
                yield ["SendNotifyMessageA", hwnd, WM_USER, 0, 0];
                return yield ["SendMessageA", hwnd, WM_USER + 1, 0, 0];
            })());
            await rig.settle();
            rig.endThread(sender.id);
            owner.release();
            await rig.settle();
            expect(heard).toEqual([WM_USER]);
        });

        test("WaitMessage comes back for a sent message, and the next function runs it", async () => {
            start();
            const order: string[] = [], owner = rig.thread((function* () {
                yield ["WaitMessage"];
                order.push("awake");
                yield ["PeekMessageA", rig.data(64), 0, 0, 0, 0];
            })());
            const hwnd = window(owner, () => { order.push("sent"); return 4; });
            await rig.settle();
            expect(order).toEqual([]);
            expect(await rig.thread(once("SendMessageA", hwnd, WM_USER, 0, 0)).result()).toBe(4);
            expect(order).toEqual(["awake", "sent"]);
        });

        test("a thread message that says nothing ends GetMessage and WaitMessage", async () => {
            start();
            const at = rig.data(64), seen: number[] = [], owner = rig.thread((function* () {
                yield ["PeekMessageA", at, 0, 0, 0, 0];
                seen.push(yield ["WaitMessage"], yield ["GetMessageA", at, 0, 0, 0], rig.memory.u32(at + rig.memory.pointerSize));
                seen.push(yield ["GetMessageA", at, 0, 0, 0]);
            })());
            await rig.settle();
            expect(rig.call("PostThreadMessageA", owner.id, 0, 0, 0)).toBe(1);
            await rig.settle();
            expect(seen).toEqual([1, 1, 0]);
            rig.call("PostThreadMessageA", owner.id, WM_QUIT, 3, 0);
            await rig.settle();
            expect(seen).toEqual([1, 1, 0, 0]);
        });

        // An AMD64 program has neither of them yet.
        if (abi === "i386") test("MsgWaitForMultipleObjects and GetQueueStatus know of it", async () => {
            start();
            const seen: number[] = [], owner = rig.thread((function* () {
                seen.push(yield ["MsgWaitForMultipleObjects", 0, 0, 0, INFINITE, QS_ALLINPUT], (yield ["GetQueueStatus", QS_ALLINPUT]) >>> 16);
                yield ["PeekMessageA", rig.data(64), 0, 0, 0, 0];
                seen.push((yield ["GetQueueStatus", QS_ALLINPUT]) >>> 16);
            })());
            const hwnd = window(owner, () => 4);
            await rig.settle();
            expect(await rig.thread(once("SendMessageA", hwnd, WM_USER, 0, 0)).result()).toBe(4);
            expect(seen).toEqual([0, QS_SENDMESSAGE, 0]);
        });

        test("the other functions that send wait for the thread of the window as well", async () => {
            start();
            const heard: number[] = [], owner = rig.thread(loop());
            const hwnd = rig.window({ procedure: ({ message }) => { heard.push(me()); return message === WM_SETTEXT ? 1 : undefined; } });
            rig.windows.getWindow(hwnd)!.creatorThreadId = owner.id;
            const text = rig.data([0x61, 0]);
            await rig.settle();
            const calls: [answer: number, ...Call][] = [[1, "SetWindowTextA", hwnd, text], [1, "SetWindowPos", hwnd, 0, 1, 2, 30, 40, 0x14]];
            if (abi === "i386") calls.push([0, "EnableWindow", hwnd, 0]);
            for (const [answer, ...call] of calls) {
                heard.length = 0;
                expect(await rig.thread(once(...call)).result()).toBe(answer);
                expect(new Set(heard)).toEqual(new Set([owner.id]));
            }
            expect(rig.windows.getWindow(hwnd)!.rect).toEqual({ x: 1, y: 2, w: 30, h: 40 });
        });

        test("a thread closes the window of another one by a message, and that one destroys it", async () => {
            start();
            const got: number[] = [], owner = rig.thread(loop(got)), hwnd = window(owner, () => 0);
            expect(await rig.thread(once("DestroyWindow", hwnd)).result()).toBe(0);
            expect(await rig.thread(once("SendMessageA", hwnd, WM_CLOSE, 0, 0)).result()).toBe(0);
            expect(rig.call("IsWindow", hwnd)).toBe(0);
        });

        test("a broadcast asks every top-level window on its own thread", async () => {
            start();
            const heard: [string, number][] = [], owner = rig.thread(loop());
            window(owner, () => { heard.push(["theirs", me()]); return 3; });
            rig.window({ procedure: ({ message }) => { if (message === WM_USER) heard.push(["mine", me()]); return message === WM_USER ? 5 : undefined; } });
            const sender = rig.thread(once("SendMessageA", HWND_BROADCAST, WM_USER, 0, 0));
            for (const each of rig.windows.getAllWindows()) if (each.creatorThreadId === rig.me) each.creatorThreadId = sender.id;
            expect(await sender.result()).toBe(1);
            expect(heard.sort()).toEqual([["mine", sender.id], ["theirs", owner.id]]);
        });

        if (abi === "i386") test("GetMessage of a thread that is gone takes no messages", async () => {
            start();
            const left = async (id: number) => {
                rig.windows.postMessage(NOBODY, WM_USER, 0, 0, 0, 0, id);
                await rig.settle();
                return rig.windows.getMessage(id)?.message;
            };
            const ended = await rig.peer("GetMessageA", rig.data(64), 0, 0, 0);
            rig.endThread(ended.id);
            await rig.settle();
            expect(await left(ended.id)).toBe(WM_USER);

            const before = await rig.peer("GetMessageA", rig.data(64), 0, 0, 0);
            // Another program, which numbers its threads anew. A wait for messages looks around after 4 ms.
            start();
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(await left(before.id)).toBe(WM_USER);
        });

        test("nobody answers for a window that does not exist", async () => {
            start();
            for (const [name, ...rest] of [["SendMessageA"], ["SendMessageTimeoutA", 0, 10, 0], ["SendNotifyMessageA"], ["SendMessageCallbackA", 0, 0]] as Call[]) {
                expect(await rig.finish(name, NOBODY, WM_USER, 0, 0, ...rest)).toEqual({ result: 0, error: ERROR_INVALID_WINDOW_HANDLE });
            }
        });

        if (abi === "AMD64") test("the upper halves of the parameters and of the answer arrive", async () => {
            start();
            const big = 0x5_0000_0007, heard: number[][] = [], owner = rig.thread(loop()), result = rig.data(8);
            const hwnd = window(owner, ({ wParam, lParam }) => { heard.push([wParam, lParam]); return big + 1; });
            expect(await rig.thread(once("SendMessageTimeoutW", hwnd, WM_USER, big, big + 2, 0, 60_000, result)).result()).toBe(1);
            expect(heard).toEqual([[big, big + 2]]);
            expect(rig.memory.u32(result) + rig.memory.u32(result + 4) * 2 ** 32).toBe(big + 1);
        });

        test("the event that a sender sleeps on is closed again", async () => {
            start();
            const owner = rig.thread(loop()), hwnd = window(owner, () => 1);
            await rig.settle();
            const before = rig.kernel.syncObjects.captureState();
            expect(await rig.thread(once("SendMessageA", hwnd, WM_USER, 0, 0)).result()).toBe(1);
            expect(rig.kernel.syncObjects.captureState()).toEqual(before);
        });
    });
});
