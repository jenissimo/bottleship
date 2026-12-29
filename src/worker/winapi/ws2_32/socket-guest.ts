/** What WinSock behaviour that exists once for i386 and AMD64 programs sees of its caller, and how its calls end. */
import { WSA, WsaFailure, type WsaSocketTable } from "../../modules/wsa-network";
import { networkConsent, type NetworkConsentReason, type NetworkConsentVerdict } from "../../net/network-consent";
import type { Guest, GuestMemory, SharedExport } from "../guest";
import type { WsaStartupCount } from "./startup";

export interface Output { readonly address: number; readonly data: Uint8Array }

/** The calling thread gets the output together with the value, and that can be long after the call. */
export interface Answer {
    readonly value: number;
    /** Without one the last error stays as it is. */
    readonly error?: number;
    readonly output?: readonly Output[];
}

export type Report = (error: number) => void;

export interface SocketGuest extends Guest {
    /** A SOCKET is the number that this table knows it by. */
    readonly sockets: WsaSocketTable;
    readonly startups: WsaStartupCount;
    /** Sets the last error of the thread that is calling now, whenever it is used. */
    reporter(): Report;
    /** The calling thread sleeps until `work` answers. `failed` is the value of a call that fails. Returns PARKED. */
    finishLater(work: Promise<Answer>, failed: number, report: Report): number;
    /** For a dispatcher that makes the call again itself when the user has answered. Returns PARKED. */
    reissue?(asked: Exclude<NetworkConsentVerdict, string>): number;
}

export type SocketFunction = (guest: SocketGuest, ...args: number[]) => Answer | Promise<Answer>;

export function reject(error: number): never {
    throw new WsaFailure(error);
}

/** WinSock reports WSAEFAULT where the program cannot access its own buffer. */
export function probe(memory: GuestMemory, address: number, size: number, write = false): void {
    if (!address || size < 0 || !(write ? memory.writable(address, size) : memory.readable(address, size))) reject(WSA.EFAULT);
}

export function readU32(memory: GuestMemory, address: number): number {
    probe(memory, address, 4);
    return memory.u32(address);
}

/** A copy, which outlives the call. */
export function readBytes(memory: GuestMemory, address: number, size: number): Uint8Array {
    if (!size) return new Uint8Array(0);
    probe(memory, address, size);
    return memory.bytes(address, size).slice();
}

export function dword(address: number, value: number): Output {
    const data = new Uint8Array(4);
    new DataView(data.buffer).setUint32(0, value, true);
    return { address, data };
}

/** An address or a SIZE_T, as long as the program has it. */
export function pointer({ pointerSize }: GuestMemory, address: number, value: number): Output {
    const data = new Uint8Array(pointerSize), view = new DataView(data.buffer);
    view.setUint32(0, value, true);
    if (pointerSize === 8) view.setUint32(4, Math.floor(value / 2 ** 32), true);
    return { address, data };
}

/** What the program may write to, for this turn only. */
export function writableBytes(memory: GuestMemory, address: number, size: number): Uint8Array {
    probe(memory, address, size, true);
    const all = memory.data();
    return new Uint8Array(all.buffer, all.byteOffset + address, size);
}

/** Writes up to the first place that the program cannot write to. Returns whether there was none. */
export function writeOutput(memory: GuestMemory, output: readonly Output[] = []): boolean {
    for (const { address, data } of output) {
        if (!data.length) continue;
        if (!memory.writable(address, data.length)) return false;
        writableBytes(memory, address, data.length).set(data);
    }
    return true;
}

/** Writes the output of an answer and returns what the program gets. */
export function deliver(memory: GuestMemory, { value, error, output }: Answer, failed: number, report: Report): number {
    if (!writeOutput(memory, output)) {
        report(WSA.EFAULT);
        return failed;
    }
    if (error !== undefined) report(error);
    return value;
}

/** Hands on a result that may come later. */
export function after<T, Result>(result: T | Promise<T>, next: (value: T) => Result): Result | Promise<Result> {
    return result instanceof Promise ? result.then(next) : next(result);
}

/** What a call needs the network for. Null when it stays inside this session. */
export type Need = (guest: SocketGuest, ...args: number[]) => NetworkConsentReason | null;

interface SocketCall {
    /** What the function returns when it fails: this value, or the error itself. */
    readonly failed?: number | "error";
    /** The function works before WSAStartup too. */
    readonly anytime?: boolean;
    /**
     * The network permission (net/network-consent.ts) that the call needs first. Before the user was asked
     * the machine is a PC on a LAN without anybody else, on which a listener waits for players to come.
     */
    readonly need?: Need;
    /** The error after the user has said no: that of a PC whose only interface is loopback. Without one the call is made. */
    readonly refused?: number;
}

function permission(need: Need | undefined, guest: SocketGuest, args: number[]): NetworkConsentVerdict {
    let reason: NetworkConsentReason | null = null;
    // The call itself reports what is wrong with its arguments.
    try { if (need && guest.startups.started) reason = need(guest, ...args); } catch { /* It fails without the network. */ }
    return reason ? networkConsent.check(reason) : "allow";
}

/** A WinSock function. It leaves its error for WSAGetLastError. */
export function socketCall<G extends SocketGuest = SocketGuest>(
    signature: string, run: (guest: G, ...args: number[]) => Answer | Promise<Answer>, { failed = -1, anytime = false, need, refused }: SocketCall = {},
): SharedExport<G> {
    // The program cannot write where it wanted the output.
    const faulted = failed === "error" ? WSA.EFAULT : failed;
    return [signature, (guest, ...args) => {
        const report = guest.reporter();
        const failure = (error: unknown): Answer => {
            if (!(error instanceof WsaFailure)) throw error;
            return { value: failed === "error" ? error.code : failed, error: error.code };
        };
        const perform = (verdict: NetworkConsentVerdict): Answer | Promise<Answer> => {
            if (verdict instanceof Promise) return verdict.then(() => perform(permission(need, guest, args)));
            try {
                if (!anytime && !guest.startups.started) reject(WSA.NOTINITIALISED);
                if (verdict === "deny" && refused !== undefined) reject(refused);
                const answer = run(guest, ...args);
                return answer instanceof Promise ? answer.catch(failure) : answer;
            } catch (error) {
                return failure(error);
            }
        };
        const verdict = permission(need, guest, args);
        if (verdict instanceof Promise && guest.reissue) return guest.reissue(verdict);
        const answer = perform(verdict);
        return answer instanceof Promise ? guest.finishLater(answer, faulted, report) : deliver(guest.memory, answer, faulted, report);
    }];
}
