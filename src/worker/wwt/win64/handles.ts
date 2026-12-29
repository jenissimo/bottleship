import { SystemResourceProvider, type HandleAttributes } from "../../core/resources/system-resource-provider";
import type { SyncObjectManager } from "../../core/scheduler/sync-objects";
import { namedObjects } from "../../modules/kernel32/named-objects";
import type { FileHandles, OpenedFile } from "../../winapi/kernel32/file-guest";
import { FileObject } from "../../winapi/kernel32/file-object";
import { CURRENT_PROCESS, CURRENT_THREAD } from "../../winapi/kernel32/handles";

/** `close` runs with the last handle. CloseHandle waits for the work that it returns. */
interface Win64Object { kind: string; data?: unknown; close?(): Promise<unknown> | void }

/** Handles of the running AMD64 process, in the kernel handle table that i386 programs use too. */
export class Win64Handles implements FileHandles {
    private readonly table = SystemResourceProvider.getInstance();
    private readonly own = new Set<number>();
    /** The running program, as its handles name it. */
    private readonly process: Win64Object = { kind: "process" };
    threads?: { readonly syncObjects: SyncObjectManager; currentObject(): Win64Object };
    /** Runs with the last handle of a file. */
    closeFile?: (file: FileObject) => Promise<unknown> | void;

    get(handle: number | bigint): Win64Object | null {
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

    data<T>(handle: number | bigint, kind: string): T | undefined {
        const object = this.get(handle);
        return object?.kind === kind ? object.data as T : undefined;
    }

    addFile(file: OpenedFile): number {
        return file instanceof FileObject ? this.create("file", file, () => this.closeFile?.(file)) : this.create("directory", file);
    }

    file(handle: number): OpenedFile | undefined {
        return this.data<OpenedFile>(handle, "file") ?? this.data<OpenedFile>(handle, "directory");
    }

    attributes(handle: number): HandleAttributes | undefined { return this.get(handle) ? this.table.getHandleAttributes(handle) : undefined; }
    setAttributes(handle: number, attributes: HandleAttributes): void { this.table.setHandleAttributes(handle, attributes); }

    isOwnProcess(handle: number): boolean | undefined {
        const object = handle === CURRENT_PROCESS ? this.process : this.get(handle);
        return object?.kind === "process" ? object === this.process : undefined;
    }

    duplicate(handle: number): number {
        if (handle === CURRENT_PROCESS) return this.add(this.process);
        if (handle === CURRENT_THREAD) return this.add(this.threads!.currentObject());
        return this.threads?.syncObjects.duplicate(handle) ?? this.add(this.get(handle)!);
    }

    close(handle: number | bigint): boolean | Promise<unknown> {
        const object = this.get(handle), value = Number(handle);
        if (!object) return false;
        // Every open of a named object returned this one handle.
        if (namedObjects.releaseByHandle(value) === "still-open") return true;
        this.own.delete(value);
        this.table.unregisterKernelObject(value);
        if (this.table.hasKernelObjectReference(object)) return true;
        return object.close?.() ?? true;
    }

    dispose(): void {
        for (const handle of this.own) void this.close(handle);
    }

    get count() { return this.own.size; }
}
