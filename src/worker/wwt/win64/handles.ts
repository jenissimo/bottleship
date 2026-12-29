import { SystemResourceProvider, type HandleAttributes } from "../../core/resources/system-resource-provider";
import type { SyncObjectManager } from "../../core/scheduler/sync-objects";
import { namedObjects } from "../../modules/kernel32/named-objects";
import type { WsaSocketTable } from "../../modules/wsa-network";
import { CompletionPorts, socketFile, type CompletionPort, type PortFile } from "../../winapi/kernel32/completion-ports";
import type { FileHandles, OpenedFile } from "../../winapi/kernel32/file-guest";
import { FileObject } from "../../winapi/kernel32/file-object";
import { ALL_ACCESS, CURRENT_PROCESS, CURRENT_THREAD } from "../../winapi/kernel32/handles";

/** `close` runs with the last handle. CloseHandle waits for the work that it returns. */
interface Win64Object { kind: string; data?: unknown; close?(): Promise<unknown> | void }

const SOCKET: Win64Object = { kind: "socket" };

/** Handles of the running AMD64 process, in the kernel handle table that i386 programs use too. */
export class Win64Handles implements FileHandles {
    private readonly table = SystemResourceProvider.getInstance();
    private readonly own = new Set<number>();
    readonly ports = new CompletionPorts();
    /** The running program, as its handles name it. */
    private readonly process: Win64Object = { kind: "process" };
    threads?: { readonly syncObjects: SyncObjectManager; currentObject(): Win64Object };
    /** Sockets are handles as well, and WinSock keeps them. Without one the program has not used it. */
    sockets?: WsaSocketTable;
    /** Runs with the last handle of a file. */
    closeFile?: (file: FileObject) => Promise<unknown> | void;

    get(handle: number | bigint): Win64Object | null {
        if (handle > 0xffffffff) return null;
        return this.table.getKernelObject(Number(handle)) ?? (this.isSocket(Number(handle)) ? SOCKET : null);
    }

    private isSocket(handle: number): boolean { return this.sockets?.isValid(handle) ?? false; }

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
        return file instanceof FileObject ? this.create("file", file, () => this.closeFile?.(file))
            : this.create("directory", file, () => { this.ports.forget(file); });
    }

    file(handle: number): OpenedFile | undefined {
        return this.data<OpenedFile>(handle, "file") ?? this.data<OpenedFile>(handle, "directory");
    }

    portFile(handle: number): PortFile | undefined {
        return this.file(handle) ?? (this.isSocket(handle) ? socketFile(this.sockets!, handle) : undefined);
    }

    attributes(handle: number): HandleAttributes | undefined {
        if (this.isSocket(handle)) return { grantedAccess: ALL_ACCESS, flags: this.sockets!.get(handle).handleFlags };
        return this.get(handle) ? this.table.getHandleAttributes(handle) : undefined;
    }

    setAttributes(handle: number, attributes: HandleAttributes): void {
        if (this.isSocket(handle)) this.sockets!.setHandleFlags(handle, 3, attributes.flags);
        else this.table.setHandleAttributes(handle, attributes);
    }

    isOwnProcess(handle: number): boolean | undefined {
        const object = handle === CURRENT_PROCESS ? this.process : this.get(handle);
        return object?.kind === "process" ? object === this.process : undefined;
    }

    duplicate(handle: number): number {
        if (handle === CURRENT_PROCESS) return this.add(this.process);
        if (handle === CURRENT_THREAD) return this.add(this.threads!.currentObject());
        // Only WSADuplicateSocket makes a second descriptor of a socket.
        if (this.isSocket(handle)) return handle;
        return this.threads?.syncObjects.duplicate(handle) ?? this.add(this.get(handle)!);
    }

    close(handle: number | bigint): boolean | Promise<unknown> {
        const object = this.get(handle), value = Number(handle);
        if (!object) return false;
        if (object === SOCKET) return this.sockets!.closesocket(value) === 0;
        // Every open of a named object returned this one handle.
        if (namedObjects.releaseByHandle(value) === "still-open") return true;
        this.own.delete(value);
        this.table.unregisterKernelObject(value);
        if (this.table.hasKernelObjectReference(object)) return true;
        if (object.kind === "iocp") this.ports.close(object as CompletionPort);
        return object.close?.() ?? true;
    }

    dispose(): void {
        this.ports.clear();
        for (const handle of this.own) void this.close(handle);
    }

    get count() { return this.own.size; }
}
