import { LogCategory, Logger } from "../../core/logger";
import { decodeAnsi } from "../../core/memory/ansi-text";
import { invalidateGuestCode } from "../../core/memory/guest-code";
import { System } from "../../core/system";
import { ConsoleDeviceHandle, isWindowsDevice } from "../../modules/kernel32/file-io-console";
import { postFileIoCompletion } from "../../modules/kernel32/sync";
import { Guest32 } from "../guest32";
import type { Device, FileGuest, FileHandles } from "./file-guest";
import { FileObject } from "./file-object";
import { FileSharing } from "./file-sharing";

const lineOf = (bytes: Uint8Array): string => decodeAnsi(bytes).replace(/\r?\n$/, "");

/** What GetStdHandle returns: 0 for the input, into which nobody types, 1 for the output and 2 for errors. */
const STANDARD: readonly Device[] = [
    { read: () => 0, write: () => undefined },
    { read: () => undefined, write(bytes) { Logger.log(LogCategory.SYSTEM, `[GUEST STDOUT] ${lineOf(bytes)}`); return bytes.length; } },
    { read: () => undefined, write(bytes) { Logger.warn(LogCategory.SYSTEM, `[GUEST STDERR] ${lineOf(bytes)}`); return bytes.length; } },
];

export class FileGuest32 extends Guest32 implements FileGuest {
    readonly sharing = new FileSharing();
    readonly handles: FileHandles = {
        add: object => System.getInstance().resourceProvider.registerKernelObject(object),
        get: handle => System.getInstance().resourceProvider.getKernelObject(handle),
        close: handle => { System.getInstance().resourceProvider.unregisterKernelObject(handle); },
        addFile: file => System.getInstance().resourceProvider.registerFileHandle(file),
        file: handle => {
            const { resourceProvider } = System.getInstance(), file = resourceProvider.getFileHandle(handle);
            return file instanceof FileObject ? file : resourceProvider.getDirectoryHandle(handle) ?? undefined;
        },
    };
    get files() { return System.getInstance().fileSystem; }

    park(work: Promise<number>): number { return this.defer(work); }

    openDevice(name: string): number {
        const device = isWindowsDevice(name);
        return device ? System.getInstance().resourceProvider.registerFileHandle(new ConsoleDeviceHandle(device)) : 0;
    }

    device(handle: number): Device | undefined {
        if (handle < STANDARD.length) return STANDARD[handle];
        const file = System.getInstance().resourceProvider.getFileHandle(handle);
        return file instanceof ConsoleDeviceHandle ? file : undefined;
    }

    filled(address: number, size: number): void {
        if (System.getInstance().process?.addressSpace?.getRegion(address)?.perms.includes("x")) invalidateGuestCode(address, size);
    }

    transferred(handle: number, signalled: boolean, bytes: number, overlapped: number): void {
        if (signalled) this.kernel.signalExternalWaitable(handle);
        if (overlapped) postFileIoCompletion(handle, bytes, overlapped);
    }
}

// @transient(calls in progress, and open files: resetFileIoState forgets them)
export const fileGuest32 = new FileGuest32();
