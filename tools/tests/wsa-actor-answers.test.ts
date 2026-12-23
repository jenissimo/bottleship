import { afterEach, expect, test } from "bun:test";
import { RootNetworkNamespace } from "../../src/worker/core/network-namespace";
import { LanNetwork } from "../../src/worker/net/lan-network";
import { WsaActorKernel } from "../../src/worker/modules/wsa-actor-kernel";
import { actorAnswerHolds, actorAnswerKey, type WsaActorIdentity } from "../../src/worker/modules/wsa-actor-protocol";
import { createWsaActorTable, type WsaActorTable } from "../../src/worker/modules/wsa-actor-table";
import { FD_READ, WSA, WsaFailure, WsaSocketTable, ipv4Address } from "../../src/worker/modules/wsa-network";
import { createWsaApiFixture } from "./fixtures/wsa-api-context";
import { lanTraffic } from "./helpers/lan-progress";
import { waitOn } from "./helpers/progress-wait";

const until = waitOn(lanTraffic);
const flags = globalThis as { __noWsaAnswerReuse?: boolean };
const cleanups: Array<() => unknown> = [];
afterEach(async () => { delete flags.__noWsaAnswerReuse; for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const failure = (attempt: () => unknown): number => {
    try { attempt(); return 0; } catch (error) { if (error instanceof WsaFailure) return error.code; throw error; }
};

/** A guest process talking to the real actor worker, with the requests it sends there counted. */
async function guest(pid: number) {
    const network = new LanNetwork(), host = new RootNetworkNamespace(network, 8, pid);
    cleanups.push(() => host.close());
    await host.barrier();
    const port = host.socketActorClient().port, post = port.postMessage.bind(port);
    let sent = 0;
    port.postMessage = ((...args: Parameters<typeof post>) => { sent++; post(...args); }) as typeof port.postMessage;
    const table = createWsaActorTable(network, () => host.socketActorClient());
    cleanups.push(() => table.reset());
    return { network, host, table, requests: (work: () => unknown) => { const before = sent; work(); return sent - before; } };
}

test("an idle server loop of accept and recvfrom stops asking the actor", async () => {
    const g = await guest(47001), m = createWsaApiFixture(g.table);
    cleanups.push(() => m.dispose());
    const call = (name: string, args: number[]) => m.api[name]!({} as never, m.ram, args) as number;
    const open = (type: number, protocol: number, port: number) => {
        const socket = call("socket", [2, type, protocol]);
        m.ram.set([2, 0, port >> 8, port & 255, 0, 0, 0, 0], 0x20000);
        expect(call("bind", [socket, 0x20000, 16])).toBe(0);
        m.put(0x20100, 1); expect(call("ioctlsocket", [socket, 0x8004667e, 0x20100])).toBe(0);
        return socket;
    };
    const listener = open(1, 6, 27015), datagrams = open(2, 17, 27015);
    expect(call("listen", [listener, 1])).toBe(0);
    const poll = () => {
        m.put(0x20200, 16); m.seed(0);
        expect(call("accept", [listener, 0x20300, 0x20200])).toBe(-1); expect(m.error()).toBe(WSA.EWOULDBLOCK);
        m.put(0x20200, 16); m.seed(0);
        expect(call("recvfrom", [datagrams, 0x21000, 1400, 0, 0x20300, 0x20200])).toBe(-1); expect(m.error()).toBe(WSA.EWOULDBLOCK);
    };
    expect(g.requests(poll)).toBeGreaterThan(0);
    expect(g.requests(() => { for (let i = 0; i < 50; i++) poll(); })).toBe(0);

    // Traffic on either socket is seen by the next poll.
    const sender = g.table.socket(2), stream = g.table.socket(1), address = ipv4Address(Uint8Array.of(127, 0, 0, 1), 27015);
    poll();
    expect(g.table.send(sender, Uint8Array.of(7, 8, 9), address)).toBe(3);
    m.put(0x20200, 16);
    await until(() => { m.put(0x20200, 16); return call("recvfrom", [datagrams, 0x21000, 1400, 0, 0x20300, 0x20200]) === 3; });
    expect([...m.ram.slice(0x21000, 0x21003)]).toEqual([7, 8, 9]);
    poll();
    failure(() => g.table.connect(stream, address));
    let accepted = -1;
    await until(() => { m.put(0x20200, 16); accepted = call("accept", [listener, 0x20300, 0x20200]); return accepted !== -1; });
    expect(g.table.get(accepted).state).toBe("connected");
    poll();
    expect(g.requests(() => { for (let i = 0; i < 50; i++) poll(); })).toBe(0);
}, 15000);

test("a change made through another client of the process is seen by the next question", async () => {
    const g = await guest(47002), other = createWsaActorTable(g.network, () => g.host.socketActorClient());
    const socket = g.table.socket(2);
    g.table.bind(socket, ipv4Address(g.network.ipv4, 6301));
    const ask = () => ({ open: g.table.isValid(socket), nonBlocking: g.table.get(socket).nonBlocking, broadcast: g.table.get(socket).broadcast });
    expect(ask()).toEqual({ open: true, nonBlocking: false, broadcast: false });
    expect(g.requests(ask)).toBe(0);
    other.setNonBlocking(socket, true);
    other.get(socket).broadcast = true;
    expect(ask()).toEqual({ open: true, nonBlocking: true, broadcast: true });
    other.closesocket(socket);
    expect(g.table.isValid(socket)).toBe(false);
    expect(failure(() => g.table.receive(socket, 16))).toBe(WSA.ENOTSOCK);
}, 10000);

test("a retired process gets no answer from before its exit", async () => {
    const g = await guest(47003), socket = g.table.socket(2);
    expect(g.table.isValid(socket)).toBe(true);
    await g.host.finishProcessLifetime();
    g.host.beginProcessLifetime();
    expect(g.table.isValid(socket)).toBe(false);
}, 10000);

test("reused answers equal the actor's own through a random socket session", async () => {
    const g = await guest(47004), t = g.table, loopback = Uint8Array.of(127, 0, 0, 1);
    let seed = 0x2f6e2b1;
    const random = (n: number) => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % n; };
    const sockets: number[] = [];
    const ports = [6401, 6402, 6403];
    const observe = (table: WsaActorTable, s: number) => {
        const say = (ask: () => unknown) => { try { return ask(); } catch (error) { return error instanceof WsaFailure ? "error " + error.code : String(error); } };
        const state = say(() => {
            const view = table.get(s);
            return { state: view.state, local: view.local, peer: view.peer, error: view.error, available: view.available, credit: view.credit,
                eof: view.eof, nonBlocking: view.nonBlocking, eventMask: view.eventMask, eventPending: view.eventPending, eventDisabled: view.eventDisabled,
                receiveLimit: view.receiveLimit, backlog: view.backlog, pending: view.pending };
        });
        return { state, valid: say(() => table.isValid(s)), readable: say(() => table.readable(s)), writable: say(() => table.writable(s)),
            exceptional: say(() => table.exceptional(s)), bytes: say(() => table.bytesAvailable(s)), mark: say(() => table.atMark(s)), connected: say(() => table.isConnected(s)) };
    };
    const asked = (s: number) => { flags.__noWsaAnswerReuse = true; try { return observe(t, s); } finally { delete flags.__noWsaAnswerReuse; } };
    const steps: Array<() => unknown> = [
        () => { if (sockets.length < 8) sockets.push(t.socket(1 + random(2))); },
        () => t.bind(pick(), ipv4Address(loopback, ports[random(3)]!)),
        () => t.listen(pick(), 2),
        () => t.connect(pick(), ipv4Address(loopback, ports[random(3)]!)),
        () => sockets.push(t.accept(pick())),
        () => t.send(pick(), new Uint8Array(1 + random(40)), random(2) ? ipv4Address(loopback, ports[random(3)]!) : undefined),
        () => t.receive(pick(), 1 + random(30), random(4) ? 0 : 2),
        () => t.receive(pick(), 16),
        () => t.setNonBlocking(pick(), !!random(2)),
        () => t.configureEvents(pick(), random(2) ? 0x3f : 0, () => {}),
        () => t.enumEvents(pick()),
        () => { t.get(pick()).receiveLimit = 64 + random(4096); },
        () => t.shutdown(pick(), random(3)),
        () => { if (sockets.length > 5) t.closesocket(sockets.splice(random(sockets.length), 1)[0]!); },
    ];
    const pick = () => sockets[random(sockets.length)] ?? 0;
    for (let i = 0; i < 3; i++) sockets.push(t.socket(1 + i % 2));
    let compared = 0;
    for (let step = 0; step < 200; step++) {
        const work = steps[random(steps.length)]!;
        failure(work);
        if (!(step & 7)) await Bun.sleep(0);
        for (const s of sockets) {
            const before = asked(s);
            observe(t, s);
            const reused = observe(t, s), after = asked(s);
            // A delivery between the two sides is not a stale answer.
            if (!Bun.deepEquals(before, after)) continue;
            expect(reused).toEqual(after);
            compared++;
        }
    }
    expect(compared).toBeGreaterThan(500);
}, 30000);

function kernelFixture() {
    const network = new LanNetwork(Uint8Array.of(2, 0, 0, 1, 2, 3)), table = new WsaSocketTable(network), kernel = new WsaActorKernel(table);
    const root: WsaActorIdentity = { pid: 1234, slot: 0, epoch: 1 }, child: WsaActorIdentity = { pid: 5000, slot: 2, epoch: 7 };
    kernel.register(root); kernel.register(child);
    cleanups.push(() => table.reset());
    const call = (command: string, args: unknown[] = [], owner = root) => kernel.execute(owner, command, args) as any;
    /** Whether `work` moved the revision. */
    const moves = (work: () => unknown) => { const before = kernel.revision; failure(work); return kernel.revision !== before; };
    return { network, table, kernel, root, child, call, moves };
}

test("the revision stands still for questions and empty polls, and moves for everything else", () => {
    const h = kernelFixture(), s = h.call("socket", [2, 2, 17]), listener = h.call("socket", [1, 2, 6]), raw = h.call("socket", [3, 2, 1]);
    h.call("bind", [s, ipv4Address(h.network.ipv4, 6501)]); h.call("bind", [listener, ipv4Address(h.network.ipv4, 6501)]); h.call("listen", [listener, 2, true]);
    for (const query of ["get", "isValid", "fileObjectId", "readable", "writable", "exceptional", "atMark", "bytesAvailable", "maxMessageSize", "isConnected"])
        expect([query, h.moves(() => h.call(query, [s]))]).toEqual([query, false]);
    expect(h.moves(() => h.call("getMulticastOption", [s, 10]))).toBe(false);
    expect(h.moves(() => h.call("receive", [s, 16]))).toBe(false);
    expect(h.moves(() => h.call("accept", [listener]))).toBe(false);
    expect(h.moves(() => h.call("enumEvents", [s]))).toBe(false);
    const mutations: Array<[string, unknown[]]> = [["set", [s, { receiveTimeout: 5 }]], ["setNonBlocking", [s, true]], ["configureEvents", [s, FD_READ]],
        ["setHandleFlags", [s, 1, 0]], ["setUdpConnReset", [s, false]], ["setMulticastOption", [s, 10, 4]], ["duplicate", [s, h.child.pid]], ["shutdown", [s, 1]],
        // An empty receive on an unbound raw socket binds it.
        ["receive", [raw, 16]], ["closesocket", [s]]];
    for (const [command, args] of mutations) expect([command, h.moves(() => h.call(command, args))]).toEqual([command, true]);
    expect(h.call("get", [raw]).local).not.toBeNull();
    expect(h.moves(() => h.call("receive", [raw, 16]))).toBe(false);
    expect(h.moves(() => h.kernel.drop(h.child))).toBe(true);
});

test("a poll that finds something, or fails otherwise, moves the revision", () => {
    const h = kernelFixture(), s = h.call("socket", [2, 2, 17]), sender = h.call("socket", [2, 2, 17]), address = ipv4Address(h.network.ipv4, 6502);
    h.call("bind", [s, address]); h.call("configureEvents", [s, FD_READ, { kind: "event", handle: 4 }]);
    h.call("send", [sender, Uint8Array.of(1), address]);
    expect(h.moves(() => h.call("enumEvents", [s]))).toBe(true);
    expect(h.moves(() => h.call("receive", [s, 16]))).toBe(true);
    expect(actorAnswerHolds("receive", [s, 16], WSA.ECONNRESET)).toBe(false);
    expect(h.moves(() => h.call("receive", [s, 16]))).toBe(false);
});

test("the revision has moved by the time the guest is told of an event or a change", () => {
    const h = kernelFixture(), s = h.call("socket", [2, 2, 17]), sender = h.call("socket", [2, 2, 17]), address = ipv4Address(h.network.ipv4, 6503);
    h.call("bind", [s, address]);
    h.call("configureEvents", [s, FD_READ, { kind: "event", handle: 4 }]);
    expect(failure(() => h.call("receive", [s, 16]))).toBe(WSA.EWOULDBLOCK);
    const answeredAt = h.kernel.revision, seen: Array<[string, boolean]> = [];
    let mirrored = answeredAt;
    h.kernel.onRevision = revision => { mirrored = revision; };
    h.kernel.attach(h.root, message => seen.push([message.type, mirrored !== answeredAt]));
    h.call("send", [sender, Uint8Array.of(1), address]);
    expect(seen).toContainEqual(["event", true]); expect(seen).toContainEqual(["changed", true]);
    expect(seen.every(([, moved]) => moved)).toBe(true);
});

test("answer keys tell apart the socket, the arguments, the operation and the handle view", () => {
    const keys = [actorAnswerKey("receive", [5, 16, 0], false), actorAnswerKey("receive", [5, 17, 0], false), actorAnswerKey("receive", [5, 16, 2], false),
        actorAnswerKey("receive", [6, 16, 0], false), actorAnswerKey("receive", [5, 16, 0], true), actorAnswerKey("get", [5], false),
        actorAnswerKey("nativeIo", [1, "get", [5]], true), actorAnswerKey("nativeIo", [2, "get", [5]], true), actorAnswerKey("nativeIo", [1, "receive", [5, 16]], true)];
    expect(keys).not.toContain(undefined);
    expect(new Set(keys).size).toBe(keys.length);
    for (const [command, args] of [["send", [5]], ["set", [5, {}]], ["nativeListenerCurrent", [5, 1]], ["nativeIo", [1, "send", [5]]], ["acceptOwned", [5]]] as const)
        expect([command, actorAnswerKey(command, [...args], false)]).toEqual([command, undefined]);
});