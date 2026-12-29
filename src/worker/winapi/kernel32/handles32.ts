import { hypercallDataManager } from "../../core/cpu/hypercall-data";
import { ResourceType, type HandleAttributes } from "../../core/resources/system-resource-provider";
import { System } from "../../core/system";
import { closeDirectoryHandle } from "../../modules/kernel32/file-io-change";
import { isConsoleDeviceHandle } from "../../modules/kernel32/file-io-console";
import { cancelFileReadEx } from "../../modules/kernel32/file-io-ex";
import { namedObjects } from "../../modules/kernel32/named-objects";
import { getVirtualProcessManager, VIRTUAL_CURRENT_PROCESS_ID } from "../../modules/kernel32/process/virtual-process-manager";
import { getWsaNativeSocketTable } from "../../modules/wsa-stub-shared";
import { socketFile, type CompletionPort, type PortFile } from "./completion-ports";
import { ports32 } from "./completion-ports32";
import type { FileGuest, FileHandles, OpenedFile } from "./file-guest";
import { closeFile, FileObject } from "./file-object";
import { CURRENT_PROCESS, CURRENT_THREAD } from "./handles";

const SOCKET = { kind: "socket" } as const;

// @transient(wiring set at module init)
const ends = new Map<string, (object: never) => void>();

/** `end` runs when the last handle of an object of this kind is closed. */
export function onLastHandle<T extends { readonly kind: string }>(kind: T["kind"], end: (object: T) => void): void {
    ends.set(kind, end);
}

/** The sockets of the process when `handle` is one of them. The resource table knows their attributes from then on. */
function socketsOf(handle: number) {
    const { process } = System.getInstance();
    return process ? getWsaNativeSocketTable(process, handle) : undefined;
}

onLastHandle<CompletionPort>("iocp", port => { ports32.close(port); });

/** The handles of an i386 program. */
export class Handles32 implements FileHandles {
    readonly ports = ports32;

    constructor(private readonly guest: FileGuest) {}

    private get table() { return System.getInstance().resourceProvider; }

    add(object: { readonly kind: string }): number { return this.table.registerKernelObject(object); }
    get(handle: number): { readonly kind?: string } | null { return this.table.getKernelObject(handle) ?? (socketsOf(handle) ? SOCKET : null); }
    addFile(file: OpenedFile): number { return this.table.registerFileHandle(file); }
    file(handle: number): OpenedFile | undefined {
        const file = this.table.getFileHandle(handle);
        return file instanceof FileObject ? file : this.table.getDirectoryHandle(handle) ?? undefined;
    }

    portFile(handle: number): PortFile | undefined {
        const file = this.file(handle), sockets = file ? undefined : socketsOf(handle);
        return sockets ? socketFile(sockets, handle) : file;
    }

    attributes(handle: number): HandleAttributes | undefined {
        socketsOf(handle);
        return this.table.getHandleAttributes(handle);
    }

    setAttributes(handle: number, attributes: HandleAttributes): void { this.table.setHandleAttributes(handle, attributes); }

    isOwnProcess(handle: number): boolean | undefined {
        if (handle === CURRENT_PROCESS) return true;
        const id = getVirtualProcessManager().getProcessIdByHandle(handle);
        return id === null ? undefined : id === VIRTUAL_CURRENT_PROCESS_ID;
    }

    duplicate(handle: number): number {
        const { table } = this, { scheduler } = System.getInstance();
        if (handle === CURRENT_PROCESS) return getVirtualProcessManager().openProcessById(VIRTUAL_CURRENT_PROCESS_ID);
        if (handle === CURRENT_THREAD) {
            // The thread itself, never what now has the number of its creation handle, which may be closed.
            const thread = scheduler.getCurrentThread()!;
            return table.registerKernelObject(thread.kernelObject ?? { kind: "thread", threadId: thread.id });
        }
        const resource = table.getResource(handle);
        switch (resource?.type) {
            case ResourceType.FILE_HANDLE: return table.registerFileHandle(resource.resource);
            case ResourceType.KERNEL_OBJECT:
                return getVirtualProcessManager().duplicateHandle(handle)
                    ?? scheduler.syncObjects.duplicate(handle) ?? table.registerKernelObject(resource.resource);
            // Only WSADuplicateSocket makes a second descriptor of a socket.
            default: return handle;
        }
    }

    close(handle: number): boolean | Promise<unknown> {
        const { table } = this, sockets = socketsOf(handle);
        if (sockets) {
            // This loads no WinSock, and requests that wait for the socket hear of it.
            sockets.nativeHandleView.closesocket(handle);
            return true;
        }
        const resource = table.getResource(handle);
        switch (resource?.type) {
            case ResourceType.FILE_HANDLE: return this.closeFile(handle);
            case ResourceType.KERNEL_OBJECT: return this.closeObject(handle, resource.resource);
            default: return false;
        }
    }

    private closeFile(handle: number): true | Promise<unknown> {
        const { table } = this, { process } = System.getInstance();
        if (process) cancelFileReadEx(process, handle);
        const file = table.unregisterFileHandle(handle)!;
        if (table.hasKernelObjectReference(file)) return true;
        if (file instanceof FileObject) return closeFile(this.guest, file) ?? true;
        if (isConsoleDeviceHandle(file)) file.close();
        else {
            closeDirectoryHandle(file);
            this.ports.forget(file);
        }
        return true;
    }

    private closeObject(handle: number, object: { readonly kind: string }): true {
        const { table } = this;
        // Every open of a named object has returned this one handle.
        if (namedObjects.releaseByHandle(handle) === "still-open") return true;
        switch (object.kind) {
            case "event": hypercallDataManager.unregisterEventMirror(handle); break;
            case "mutex": hypercallDataManager.unregisterMutexMirror(handle); break;
            case "thread": hypercallDataManager.forgetThreadSuspendCount(handle);
        }
        table.unregisterKernelObject(handle);
        if (!table.hasKernelObjectReference(object)) ends.get(object.kind)?.(object as never);
        return true;
    }
}
