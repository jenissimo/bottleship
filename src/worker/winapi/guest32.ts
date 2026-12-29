import { cpuViews } from "../core/cpu/cpu-views";
import { guestProcessorCount } from "../core/guest-cpu-identity";
import { isValidUserAddress } from "../core/memory/address-guard";
import { Mem } from "../core/memory/mem-accessor";
import { dispatchThreadApcs } from "../core/scheduler/apc-dispatch";
import { WAIT_BLOCKED_NO_SWITCH } from "../core/scheduler/types";
import { System } from "../core/system";
import { raiseGuestAccessViolation } from "../core/thunking/guest-fault";
import type { ThunkImplementation, ThunkResult, X86Context } from "../core/thunking/thunk-dispatcher";
import { getCPU } from "../core/thunking/thunk-utils";
import { invokeShared, PARKED, parametersOf, type Guest, type GuestMemory, type SharedExport, type SharedExports } from "./guest";

// @transient(empty, and nobody writes to it)
const NOTHING = new Uint8Array(0);

// @transient(empty, and nobody writes to it)
const NO_DATA: DataView = new DataView(NOTHING.buffer);

// @transient(scratch for one conversion)
const BITS: DataView = new DataView(new ArrayBuffer(4));

function floatOf(bits: number): number {
    BITS.setUint32(0, bits);
    return BITS.getFloat32(0);
}

/** Without a region map (unit tests) all of memory but NULL belongs to the program. */
const admitted = (address: number, size: number, perms: "r" | "rw"): boolean =>
    System.getInstance().process?.addressSpace ? isValidUserAddress(address, size, perms) : address !== 0 && address + size <= (Mem.getView()?.length ?? 0);

/**
 * Whether the CPU would let the program write there itself. The region map can refuse more, and what
 * guest code uses without asking us (a section taken by an inline stub) must not be refused here.
 */
function usable(address: number, size: number): boolean {
    const process = System.getInstance().process, length = process?.getCurrentMemory?.().length;
    return address !== 0 && (length === undefined || address + size <= length) &&
        process?.pageTableManager?.isRangeAccessible(address, size, true) !== false;
}

export const memory32: GuestMemory = {
    pointerSize: 4,
    readable: (address, size) => admitted(address, size, "r"),
    writable: (address, size) => admitted(address, size, "rw"),
    usable,
    u8: address => Mem.readUint8(address) ?? 0,
    u16: address => Mem.readUint16(address) ?? 0,
    u32: address => Mem.readUint32(address) ?? 0,
    i32: address => Mem.readInt32(address) ?? 0,
    pointer: address => Mem.readUint32(address) ?? 0,
    setU32: (address, value) => { Mem.writeUint32(address, value); },
    setPointer: (address, value) => { Mem.writeUint32(address, value); },
    bytes: (address, size) => Mem.readBytes(address, size) ?? NOTHING,
    data: () => Mem.getDataView() ?? NO_DATA,
};

export class Guest32 implements Guest {
    readonly memory = memory32;
    upper = 0;
    protected call!: X86Context;
    private cleanup = 0;
    private deferred: ThunkResult | Promise<number> | Promise<ThunkResult> | null = null;

    get kernel() { return System.getInstance().scheduler; }
    get processors() { return guestProcessorCount(); }

    /** The guest during one stdcall call with `cleanup` bytes of arguments. */
    at(call: X86Context, cleanup: number): this {
        this.call = call;
        this.cleanup = cleanup;
        return this;
    }

    /** What the dispatcher gets for the value that a shared function returned. */
    answer(value: number): number | ThunkResult | Promise<number> | Promise<ThunkResult> {
        return value === PARKED ? this.deferred! : value;
    }

    protected defer(result: ThunkResult | Promise<number> | Promise<ThunkResult>): number {
        this.deferred = result;
        return PARKED;
    }

    private sleep(): number {
        return this.defer({ value: 0, blockedNoSwitch: true, stackCleanup: this.cleanup });
    }

    fault(address: number, size: number): number {
        let at = address;
        while (at < address + size && this.memory.writable(at, 1)) ++at;
        return this.defer(raiseGuestAccessViolation(this.call, System.getInstance().process!.getCurrentMemory(), at, "w", this.cleanup));
    }

    wait(handles: number[], all: boolean, timeoutMs: number, alertable: boolean): number {
        const { call, cleanup, kernel } = this;
        if (alertable) {
            // WAIT_IO_COMPLETION without the routines having run would make the program wait again for ever.
            const apcs = dispatchThreadApcs(kernel, System.getInstance().process?.dispatcher?.callbackManager, call, "alertable wait", cleanup);
            if (apcs) return this.defer(apcs);
        }
        const result = kernel.waitForObjectsWithContext(
            handles, all, timeoutMs, this.memory.u32(call.esp), call.esp + 4 + cleanup, call, alertable);
        return result === WAIT_BLOCKED_NO_SWITCH ? this.sleep() : result;
    }

    waitForSection(section: number, event: number): number {
        const { call, cleanup, kernel } = this, returnAddress = this.memory.u32(call.esp);
        if (kernel.handsSectionsOver) kernel.enterCriticalSectionWithContext(section, event, returnAddress, call.esp + 4 + cleanup, call);
        else kernel.waitForCriticalSection(event, returnAddress, call);
        return this.sleep();
    }
}

// @transient(holds the call being answered, and only until it is answered)
export const guest32 = new Guest32();

/** How the parameters of a shared function are read from the arguments of a stdcall. */
export function argumentsOf32(signature: string) {
    const { letters, places, args: slots } = parametersOf(signature, 2);
    const at = (args: number[], i: number) => {
        switch (letters[i]) {
            case "i": return args[places[i]!]! | 0;
            case "f": return floatOf(args[places[i]!]!);
            case "q": return (args[places[i]! + 1]! | 0) * 0x100000000 + (args[places[i]!]! >>> 0);
            case "M": return 0;
            default: return args[places[i]!]! >>> 0;
        }
    };
    return { count: letters.length, at, cleanup: 4 * slots };
}

/** A result of 64 bits is in EDX:EAX. */
function largeResult(value: number): number {
    const cpu = getCPU(System.getInstance().process?.v86);
    if (cpu) cpuViews(cpu).reg32[2] = Math.floor(value / 0x100000000);
    return value >>> 0;
}

function bind<G extends Guest32>([signature, run]: SharedExport<G>, guest: G): ThunkImplementation {
    const { count, at, cleanup } = argumentsOf32(signature);
    if (signature.endsWith(":q")) return (call, _mem, args) => largeResult(invokeShared(run, guest.at(call, cleanup), count, at, args));
    return (call, _mem, args) => guest.at(call, cleanup).answer(invokeShared(run, guest, count, at, args));
}

/** Handlers of an i386 module for shared functions. */
export function exports32<G extends Guest32 = Guest32>(table: SharedExports<G>, guest = guest32 as G): Record<string, ThunkImplementation> {
    return Object.fromEntries(Object.entries(table).map(([name, shared]) => [name, bind(shared, guest)]));
}
