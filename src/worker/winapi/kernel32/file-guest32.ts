import { System } from "../../core/system";
import { ConsoleDeviceHandle, isWindowsDevice } from "../../modules/kernel32/file-io-console";
import { Guest32 } from "../guest32";
import type { FileGuest, FileHandles } from "./file-guest";
import { FileObject } from "./file-object";
import { FileSharing } from "./file-sharing";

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
}

// @transient(calls in progress, and open files: resetFileIoState forgets them)
export const fileGuest32 = new FileGuest32();
