import type { System } from "../../core/system";
import { CERTIFICATE_EXPORTS } from "../../winapi/crypt32/certificate-exports";
import { Certificates } from "../../winapi/crypt32/certificates";
import type { CryptGuest } from "../../winapi/crypt32/crypt-guest";
import { PROTECTION_EXPORTS } from "../../winapi/crypt32/protect";
import type { HandleGuest } from "../../winapi/kernel32/handles";
import type { Win64Heap } from "./heap";
import type { Win64Machine } from "./machine";
import { defineShared } from "./shared";

export function installWin64Crypt32({ imports }: Win64Machine, system: Pick<System, "registry">, caller: HandleGuest, heap: Win64Heap): void {
    const guest: CryptGuest = {
        ...caller, certificates: new Certificates(),
        get container() { return system.registry.serialize().gameId; },
        allocate: size => Number(heap.alloc(size, true)),
        free: address => { heap.free(BigInt(address)); },
        finishLater: (work, finish) => caller.park(work.then(finish)),
    };
    defineShared(imports, "crypt32.dll", guest, { ...CERTIFICATE_EXPORTS, ...PROTECTION_EXPORTS });
}
