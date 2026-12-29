import { SystemResourceProvider } from "../../core/resources/system-resource-provider";
import { namedObjects } from "../../modules/kernel32/named-objects";

/** `close` runs with the last handle. CloseHandle waits for the work that it returns. */
interface Win64Object { kind: string; data?: unknown; close?(): Promise<unknown> | void }

/** Handles of the running AMD64 process, in the kernel handle table that i386 programs use too. */
export class Win64Handles {
    private readonly table = SystemResourceProvider.getInstance();
    private readonly own = new Set<number>();

    private at(handle: number | bigint): Win64Object | null {
        return handle <= 0xffffffff ? this.table.getKernelObject(Number(handle)) : null;
    }

    add(object: Win64Object): number {
        const handle = this.table.registerKernelObject(object);
        if (handle) this.own.add(handle);
        return handle;
    }

    create(kind: string, data: unknown, close?: Win64Object["close"]): number {
        return this.add({ kind, data, close });
    }

    /** What a handle of any kind names. */
    object(handle: number): unknown { return this.at(handle); }

    get<T>(handle: number | bigint, kind: string): T | undefined {
        const object = this.at(handle);
        return object?.kind === kind ? object.data as T : undefined;
    }

    close(handle: number | bigint): boolean | Promise<unknown> {
        const object = this.at(handle), value = Number(handle);
        if (!object) return false;
        // Every open of a named object returned this one handle.
        if (namedObjects.releaseByHandle(value) === "still-open") return true;
        this.own.delete(value);
        this.table.unregisterKernelObject(value);
        return object.close?.() ?? true;
    }

    dispose(): void {
        for (const handle of this.own) void this.close(handle);
    }

    get count() { return this.own.size; }
}
