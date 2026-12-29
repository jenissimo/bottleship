import type { DeferredWrite, ThunkResult } from "../../core/thunking/thunk-dispatcher";
import type { WsaSocketTable } from "../../modules/wsa-network";
import { Guest32 } from "../guest32";
import type { Answer, Output, Report, SocketGuest } from "./socket-guest";
import type { WsaStartupCount } from "./startup";

/** `capture` gives a setter for the thread that is calling now, which can be used when another one runs. */
export type WsaErrorSetter = Report & { capture?: () => Report };

export function deferredWrites(address: number, data: Uint8Array): DeferredWrite[] {
    const view = new DataView(data.buffer, data.byteOffset, data.length), writes: DeferredWrite[] = [];
    let i = 0;
    for (; i + 4 <= data.length; i += 4) writes.push({ address: address + i, value: view.getUint32(i, true), size: 4 });
    for (; i < data.length; ++i) writes.push({ address: address + i, value: data[i]!, size: 1 });
    return writes;
}

export const deferredOutput = (output: readonly Output[]): DeferredWrite[] => output.flatMap(({ address, data }) => deferredWrites(address, data));

/** An i386 program that uses `sockets`. */
export class SocketGuest32 extends Guest32 implements SocketGuest {
    constructor(readonly sockets: WsaSocketTable, private readonly setError: WsaErrorSetter, readonly startups: WsaStartupCount) { super(); }

    reporter(): Report { return this.setError.capture?.() ?? this.setError; }

    finishLater(work: Promise<Answer>, _failed: number, report: Report): number {
        // The dispatcher writes the output when the calling thread goes on.
        return this.defer(work.then<ThunkResult>(({ value, error, output = [] }) => {
            if (error !== undefined) report(error);
            return { value, deferredWrites: deferredOutput(output) };
        }));
    }

    reissue(asked: Promise<ThunkResult>): number { return this.defer(asked); }
}
