import { createSocket, type Socket } from "node:dgram";
import { networkInterfaces } from "node:os";

export interface LinkLocalIpv6 { address: string; scopeid: number }

function roundTrips(host: string, timeoutMs: number): Promise<boolean> {
    return new Promise(resolve => {
        const sender = createSocket("udp6"), receiver = createSocket("udp6");
        let done = false;
        const finish = (ok: boolean) => {
            if (done) return;
            done = true; clearTimeout(timer);
            for (const socket of [sender, receiver]) try { socket.close(); } catch { /* never bound */ }
            resolve(ok);
        };
        const timer = setTimeout(() => finish(false), timeoutMs);
        sender.on("error", () => finish(false)); receiver.on("error", () => finish(false));
        receiver.on("message", () => finish(true));
        receiver.bind({ address: host, port: 0, ipv6Only: true }, () =>
            sender.bind({ address: host, port: 0, ipv6Only: true }, () => sender.send(Buffer.of(1), receiver.address().port, host)));
    });
}

/**
 * A link-local IPv6 address of this host that delivers a datagram to itself, or null.
 *
 * The host's interfaces are not the test's to assume: VPN and tunnel adapters connect and drop
 * while a suite runs, and some (a Tailscale tunnel) never loop link-local traffic back, so "the
 * first fe80 address" depends on what the machine is doing. Each candidate is probed instead.
 */
export async function loopbackLinkLocalIpv6(timeoutMs = 1000): Promise<LinkLocalIpv6 | null> {
    const candidates = Object.values(networkInterfaces()).flat()
        .filter(item => item?.family === "IPv6" && item.address.startsWith("fe80:") && item.scopeid);
    for (const item of candidates) {
        const host = item!.address.split("%")[0] + "%" + item!.scopeid;
        if (await roundTrips(host, timeoutMs)) return { address: item!.address, scopeid: item!.scopeid! };
    }
    return null;
}

export interface UdpEnd { type: "udp4" | "udp6"; address: string; ipv6Only?: boolean }

function bindUdp(socket: Socket, end: UdpEnd, port: number): Promise<void> {
    return new Promise((resolve, reject) => {
        socket.once("error", reject);
        socket.bind({ address: end.address, port, ipv6Only: end.ipv6Only }, () => { socket.removeListener("error", reject); resolve(); });
    });
}

/**
 * One port number bound on two sockets, e.g. the same service on IPv6 and IPv4. The OS picks a
 * port that is free in the first socket's family only; another process may hold that number in
 * the second, so take a fresh one and retry rather than assume.
 */
export async function bindSameUdpPort(first: UdpEnd, second: UdpEnd, setup: ((socket: Socket) => void)[] = [], attempts = 32):
    Promise<{ first: Socket; second: Socket; port: number }> {
    for (let attempt = 1; ; attempt++) {
        const a = createSocket(first.type), b = createSocket(second.type);
        setup[0]?.(a); setup[1]?.(b);
        try {
            await bindUdp(a, first, 0);
            const port = a.address().port;
            await bindUdp(b, second, port);
            return { first: a, second: b, port };
        } catch (error) {
            for (const socket of [a, b]) try { socket.close(); } catch { /* never bound */ }
            const code = (error as { code?: string }).code;
            if (attempt >= attempts || (code !== "EADDRINUSE" && code !== "EACCES")) throw error;
        }
    }
}