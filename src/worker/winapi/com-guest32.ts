import { allocateComObject, freeComObject } from "../core/com/com-memory";
import { installComVtable } from "../core/com/install-com-vtable";
import type { Process } from "../core/process";
import type { ComGuest } from "./com";
import type { SharedExports } from "./guest";
import { argumentsOf32, exports32, Guest32 } from "./guest32";

/** An i386 program with COM objects. The dispatcher and the diagnostics know their methods as those of `library`. */
export class ComGuest32 extends Guest32 implements ComGuest {
    // @transient(as old as the tables, and those belong to one program)
    private readonly tables = new Map<string, number>();

    constructor(private readonly process: Process, private readonly library: string) { super(); }

    vtable(name: string, methods: SharedExports<ComGuest>): number {
        // Two versions of a library can have an interface in common, each with functions of its own.
        const count = (this.tables.get(name) ?? 0) + 1;
        this.tables.set(name, count);
        const prefix = count > 1 ? `${name}_${count}` : name;
        const named = Object.fromEntries(Object.entries(methods).map(([method, shared]) => [`${prefix}_${method}`, shared]));
        const table = installComVtable(this.process, {
            moduleName: this.library, logLabel: name, handlers: exports32<ComGuest32>(named, this),
            methods: Object.entries(named).map(([method, [signature]]) => {
                const { cleanup } = argumentsOf32(signature);
                return { name: method, argCount: cleanup / 4, stackCleanupBytes: cleanup };
            }),
        });
        if (!table) throw new Error(`No table for ${name}`);
        return table.vtableAddr;
    }

    addObject(table: number): number { return allocateComObject(this.process.memory, this.process.getCurrentMemory(), table); }
    removeObject(address: number): void { freeComObject(this.process.memory, address); }

    allocate(size: number): number {
        try {
            // What Map of Direct3D 11 returns is aligned like this at feature level 10.0 and above.
            return this.process.memory.alloc(size, "HEAP", "rw", 16);
        } catch {
            return 0;
        }
    }

    free(address: number): void { this.process.memory.free(address); }
    park(work: Promise<number>): number { return this.defer(work); }
}
