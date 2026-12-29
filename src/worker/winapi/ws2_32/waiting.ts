/** How a call on a blocking socket waits: it is tried anew whenever the sockets of the program have changed. */
import { WSA, WsaFailure, type WsaPacket, type WsaSocketTable } from "../../modules/wsa-network";
import { startTimer } from "../../runtime/long-timer";
import { reject } from "./socket-guest";

const wouldBlock = (error: unknown): boolean => error instanceof WsaFailure && error.code === WSA.EWOULDBLOCK;

interface Waiting<T> {
    /** SO_RCVTIMEO or SO_SNDTIMEO in milliseconds. 0 waits for ever. */
    readonly timeout?: number;
    /** What the other side frees is not announced, so it has to be asked for. */
    readonly poll?: boolean;
    /** The part that is there when the time is over. */
    readonly partial?: () => T | undefined;
    /** The call waits on a nonblocking socket too. */
    readonly always?: boolean;
}

export function waitOperation<T>(
    table: WsaSocketTable, socket: number, attempt: () => T, { timeout = 0, poll = false, partial, always = false }: Waiting<T> = {},
): T | Promise<T> {
    try {
        return attempt();
    } catch (error) {
        if (!wouldBlock(error) || (!always && table.get(socket).nonBlocking)) throw error;
    }
    const generation = table.generation, signal = table.blockingSignal;
    if (signal?.aborted) reject(WSA.EINTR);
    return new Promise<T>((resolve, fail) => {
        let settled = false, checking = false;
        let pollTimer: ReturnType<typeof setTimeout> | undefined;
        let unsubscribe = () => {}, stopTimer = () => {};
        const finish = (error?: unknown, value?: T) => {
            if (settled) return;
            settled = true;
            unsubscribe();
            signal?.removeEventListener("abort", abort);
            stopTimer();
            clearTimeout(pollTimer);
            if (error) fail(error); else resolve(value!);
        };
        const abort = () => finish(new WsaFailure(WSA.EINTR));
        const check = () => {
            if (settled || checking) return;
            if (generation !== table.generation || !table.isValid(socket)) return abort();
            checking = true;
            try {
                finish(undefined, attempt());
            } catch (error) {
                if (!wouldBlock(error)) finish(error);
                else if (poll && !pollTimer) pollTimer = setTimeout(() => { pollTimer = undefined; check(); }, 10);
            } finally {
                checking = false;
            }
        };
        signal?.addEventListener("abort", abort, { once: true });
        unsubscribe = table.subscribe(check);
        if (timeout) stopTimer = startTimer(timeout, () => {
            const result = partial?.();
            if (result !== undefined) finish(undefined, result); else finish(new WsaFailure(WSA.ETIMEDOUT));
        });
        check();
    });
}

export interface ReceiveAttempt { (): WsaPacket; partial(): WsaPacket | undefined; }

const PEEK = 2, WAITALL = 8;

/** MSG_WAITALL takes what has come, so that the other side can go on sending while the program waits for the rest. */
export function receiveAttempt(table: WsaSocketTable, socket: number, length: number, flags: number): ReceiveAttempt {
    const chunks: Uint8Array[] = [];
    let count = 0, source: WsaPacket["from"] | undefined, done = false;
    const packed = (): WsaPacket => {
        const data = new Uint8Array(count);
        let position = 0;
        for (const chunk of chunks) { data.set(chunk, position); position += chunk.length; }
        return { data, from: source! };
    };
    const attempt = () => {
        if (!(flags & WAITALL) || table.get(socket).type !== 1 || (flags & PEEK)) return table.receive(socket, length, flags);
        if (done) return packed();
        while (count < length || !length) {
            let packet: WsaPacket;
            try {
                packet = table.receive(socket, length - count, flags & ~WAITALL);
            } catch (error) {
                if (count && error instanceof WsaFailure && !wouldBlock(error)) { done = true; return packed(); }
                throw error;
            }
            source = packet.from;
            chunks.push(packet.data);
            count += packet.data.length;
            if (!packet.data.length || count >= length) { done = true; return packed(); }
        }
        return packed();
    };
    return Object.assign(attempt, { partial: () => count ? packed() : undefined });
}
