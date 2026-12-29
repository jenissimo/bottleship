import { System } from "../../core/system";
import { exports as heap } from "../../modules/kernel32/memory";
import { Guest32 } from "../guest32";
import { Certificates } from "./certificates";
import type { CryptGuest } from "./crypt-guest";

export class CryptGuest32 extends Guest32 implements CryptGuest {
    readonly certificates = new Certificates(open => this.mark(open));
    /** Of an object that exists while something is open. A savestate, which cannot hold certificates, refuses it by its kind. */
    private handle = 0;

    get container() { return System.getInstance().registry.serialize().gameId; }

    allocate(size: number): number { return this.local("LocalAlloc", 0x40, size); }
    free(address: number): void { this.local("LocalFree", address); }

    finishLater<Result>(work: Promise<Result>, finish: (result: Result) => number): number {
        const process = System.getInstance().process, generation = process?.resetGeneration;
        const lives = () => System.getInstance().process === process && process?.resetGeneration === generation;
        const answer: Promise<number> = work.then(result => lives() ? finish(result) : 0);
        return this.defer(answer);
    }

    /** For the next program. The old one has taken its handles along. */
    forget(): void {
        this.certificates.clear();
        this.handle = 0;
    }

    private local(name: "LocalAlloc" | "LocalFree", ...args: number[]): number {
        return Number(heap[name]!(this.call, System.getInstance().process!.getCurrentMemory(), args)) >>> 0;
    }

    private mark(open: boolean): void {
        const { resourceProvider } = System.getInstance();
        if (open) this.handle ||= resourceProvider.registerKernelObject({ kind: "certificates" });
        else if (this.handle) {
            resourceProvider.unregisterKernelObject(this.handle);
            this.handle = 0;
        }
    }
}

// @refuse(while something is open the handle table has an object without a codec)
export const cryptGuest32 = new CryptGuest32();
