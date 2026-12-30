import type { HandleGuest } from "../../winapi/kernel32/handles";
import { Sections, type ViewMemory } from "../../winapi/kernel32/sections";
import { SYSTEM_INFO_EXPORTS, type SystemGuest } from "../../winapi/kernel32/system-info";
import {
    MEM_COMMIT, MEM_FREE, MEM_IMAGE, MEM_PRIVATE, MEM_RESERVE, PAGE_EXECUTE_READWRITE, PAGE_NOACCESS, PAGE_READWRITE, VIRTUAL_MEMORY_EXPORTS,
    type PageGuest, type PageRun, type PageStore,
} from "../../winapi/kernel32/virtual-memory";
import type { Win64Machine } from "./machine";
import { PAGE, type RangeKind, type Win64Memory } from "./memory";
import { defineShared } from "./shared";

/** What CPUID of the translated code says: family 15, model 2, stepping 9. */
const PROCESSOR = { architecture: 9, type: 8664, level: 15, revision: 0x0209 };

function reserve(memory: Win64Memory, kind: RangeKind, base: number, size: number, protection: number, commit: boolean, topDown = false): number {
    const at = base || memory.room(size, topDown);
    if (!at || !memory.add(at, size, kind, protection)) return 0;
    if (commit) memory.commit(at, size, protection);
    return at;
}

function pageStore(machine: Win64Machine): PageStore {
    const { memory } = machine, { limit } = memory;
    const run: PageRun = { base: 0, size: 0, allocation: 0, given: 0, state: 0, protection: 0, type: 0 };
    return {
        limit,
        describe(page) {
            const range = memory.rangeAt(page);
            run.base = page;
            if (!range) {
                run.size = (memory.nextRange(page)?.base ?? limit) - page;
                run.allocation = run.given = run.type = 0;
                run.state = MEM_FREE;
                run.protection = PAGE_NOACCESS;
                return run;
            }
            run.size = memory.sameProtection(page, range.base + range.size) - page;
            run.allocation = range.base;
            run.given = range.given;
            run.protection = memory.protectionAt(page);
            run.state = run.protection ? MEM_COMMIT : MEM_RESERVE;
            run.type = range.kind === "image" || range.kind === "thunks" ? MEM_IMAGE : MEM_PRIVATE;
            return run;
        },
        reservation(page) {
            const range = memory.rangeAt(page);
            return range && (range.kind === "program" || range.kind === "view") ? range : null;
        },
        reserve: (base, size, protection, commit, topDown) => reserve(memory, "program", base, size, protection, commit, topDown),
        commit(page, size, protection) {
            memory.commit(page, size, protection);
            return true;
        },
        decommit: (page, size) => memory.decommit(page, size),
        release: base => memory.remove(base),
        protect(page, size, protection) {
            const range = memory.rangeAt(page), end = page + size, old = memory.protectionAt(page);
            if (!range || range.kind === "thunks" || end > range.base + range.size) return 0;
            for (let at = page; at < end; at = memory.sameProtection(at, end)) if (!memory.protectionAt(at)) return 0;
            memory.commit(page, size, protection);
            return old;
        },
        changed: (address, size) => machine.codeWritten(address, size),
    };
}

function viewMemory(machine: Win64Machine): ViewMemory {
    const { memory } = machine;
    return {
        allocate: (size, address, executable, reserved) =>
            reserve(memory, "view", address, Math.ceil(size / PAGE) * PAGE, executable ? PAGE_EXECUTE_READWRITE : PAGE_READWRITE, !reserved),
        free: address => memory.remove(address),
        // Whatever the program has done to the protection.
        blockBytes: (address, size) => new Uint8Array(memory.wasm.buffer, address, size),
        changed: (address, size) => machine.codeWritten(address, size),
        unprotect(address, size) {
            const { given } = memory.rangeAt(address)!, end = address + size;
            for (let at = address, next = at; at < end; at = next) {
                next = memory.sameProtection(at, end);
                if (memory.protectionAt(at)) memory.commit(at, next - at, given);
            }
        },
    };
}

/** VirtualAlloc, what the program can know of the machine, and the memory of its sections. */
export function installWin64Memory(machine: Win64Machine, caller: HandleGuest): Sections {
    const { memory } = machine, sections = new Sections(viewMemory(machine));
    const guest: PageGuest & SystemGuest = {
        ...caller, pages: pageStore(machine), sections, processor: PROCESSOR,
        memoryStatus: () => ({ total: memory.limit, available: memory.limit - memory.committed }),
    };
    defineShared(machine.imports, "kernel32.dll", guest, { ...VIRTUAL_MEMORY_EXPORTS, ...SYSTEM_INFO_EXPORTS });
    return sections;
}
