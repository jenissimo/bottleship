import { System } from "../../core/system";
import { Guest32 } from "../guest32";
import { storageError, type FileGuest, type FileHandles } from "./file-guest";
import { FileSharing } from "./file-sharing";
import { FileTimeStore } from "./file-times";

export class FileGuest32 extends Guest32 implements FileGuest {
    readonly sharing = new FileSharing();
    readonly times = new FileTimeStore();
    readonly handles: FileHandles = {
        add: object => System.getInstance().resourceProvider.registerKernelObject(object),
        get: handle => System.getInstance().resourceProvider.getKernelObject(handle),
        close: handle => { System.getInstance().resourceProvider.unregisterKernelObject(handle); },
    };
    get files() { return System.getInstance().fileSystem; }

    settle(work: Promise<number>): number {
        const report = this.kernel.captureLastError();
        return this.defer(work.catch(storageError).then(error => {
            if (error) report(error);
            return error ? 0 : 1;
        }));
    }
}

// @transient(calls in progress, and file times that end with the program: resetFileIoState drops them)
export const fileGuest32 = new FileGuest32();
