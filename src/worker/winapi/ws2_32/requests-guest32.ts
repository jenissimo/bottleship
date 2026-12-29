import { isValidAddress } from "../../core/memory/address-guard";
import { writeGuestCode } from "../../core/memory/guest-code";
import { Mem } from "../../core/memory/mem-accessor";
import type { Process } from "../../core/process";
import { System } from "../../core/system";
import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { reserveControlApc } from "../../modules/wsa-control-apc";
import { WSA, type WsaSocketTable } from "../../modules/wsa-network";
import type { VfsFileHandle } from "../../runtime/filesystem/vfs";
import { parametersOf } from "../guest";
import { memory32 } from "../guest32";
import { ports32 } from "../kernel32/completion-ports32";
import { EXTENSION_EXPORTS } from "./extensions";
import type { RequestGuest } from "./overlapped";
import { SocketRequests, type Routine } from "./requests";
import { reject } from "./socket-guest";
import { deferredOutput, SocketGuest32, type WsaErrorSetter } from "./socket-guest32";
import type { WsaStartupCount } from "./startup";
import { errorOfSocketStatus } from "./status";

// @refuse(the winsock participant refuses while a request is not over)
const requests = new WeakMap<WsaSocketTable, SocketRequests>();

/** All requests on the sockets of a program are here, whichever DLL has made them. */
export function requestsOf(table: WsaSocketTable, process: Process): SocketRequests {
    let own = requests.get(table);
    if (!own) requests.set(table, own = new SocketRequests(table, {
        memory: memory32, ports: ports32,
        get kernel() { return System.getInstance().scheduler; },
        get epoch() { return process.resetGeneration; },
        publish: (output, wanted, done) => { process.enqueueCompletion(deferredOutput(output), done, wanted); },
    }));
    return own;
}

export const requestsOpenForSavestate = (table: WsaSocketTable): string[] => requests.get(table)?.openForSavestate() ?? [];

const EXTENSION_MODULE = "__winsock";

/** An i386 program that makes requests. `handlers` has the extension functions. */
export class RequestGuest32 extends SocketGuest32 implements RequestGuest {
    constructor(
        sockets: WsaSocketTable, setError: WsaErrorSetter, startups: WsaStartupCount, private readonly program: Process | undefined,
        private readonly handlers: () => Record<string, ThunkImplementation>,
    ) { super(sockets, setError, startups); }

    private get process(): Process { return this.program ?? System.getInstance().process ?? reject(WSA.EFAULT); }

    get requests() { return requestsOf(this.sockets, this.process); }
    get files() { return System.getInstance().fileSystem; }

    openFile(handle: number): VfsFileHandle | undefined { return System.getInstance().resourceProvider.getFileHandle(handle)?.vfsHandle; }

    routine(address: number, overlapped: number, hidden = false): Routine {
        if (!isValidAddress(Mem.getView()!, address, 1, "rx")) reject(WSA.EFAULT);
        const { scheduler } = System.getInstance(), thread = scheduler.getCurrentThreadId(), lifetime = hidden ? [reserveControlApc(this.process)] : [];
        return {
            run: (status, bytes, flags) => { scheduler.queueWsaCompletionApc(thread, address, errorOfSocketStatus(status), bytes, overlapped, flags, ...lifetime); },
            drop: () => { lifetime[0]?.onDiscard?.(); },
        };
    }

    extension(name: string): number {
        const { dispatcher, thunkGenerator } = this.process;
        if (!dispatcher) reject(WSA.ENOBUFS);
        let address: number = thunkGenerator.getExportAddress(`${EXTENSION_MODULE}:${name}`);
        if (!address) {
            const { args } = parametersOf(EXTENSION_EXPORTS[name]![0]), stub = thunkGenerator.allocateOneStub(EXTENSION_MODULE, name, args, "stdcall", args * 4);
            writeGuestCode(this.process.getCurrentMemory(), stub.code, stub.address);
            address = stub.address;
        }
        dispatcher.register(EXTENSION_MODULE, name, this.handlers()[name]!);
        return address;
    }
}
