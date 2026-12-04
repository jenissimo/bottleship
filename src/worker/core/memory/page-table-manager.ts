/**
 * PageTableManager — x86 page directory + page tables for virtual memory protection.
 *
 * Enables real #PF on decommitted pages instead of zeroing memory (which corrupts
 * heap metadata in games like StarCraft's storm.dll SBH allocator).
 *
 * Identity-mapped by default; internal data leases may install nonidentity pages.
 * Non-present pages fault via #PF (vector 14).
 *
 * Maps the FULL 4GB address space (all 1024 PDEs). v86's WASM linear
 * memory is larger than the configured guest memory, so games may access addresses
 * beyond the configured size (e.g., reading uninitialized pointers). Without full
 * mapping, these accesses would #PF — but before paging they silently succeeded.
 *
 * Tables live at MEM_PAGETABLE_BASE (inside the NOACCESS red zone), never in the low
 * gap below HEAP: that gap is PE-image territory — an EXE at ImageBase 0x00400000 with
 * a multi-MB BSS reaches well past 11MB, and an overlap is silent and lethal (the
 * walker's A/D-bit writes land in the guest's globals, the guest's writes in our PTEs).
 * Layout: page directory 4KB, then 1024 page tables (4MB) covering the full 4GB.
 */

import { Logger, LogCategory } from '../logger';
import { setWriteMapBase } from './address-space';
import { invalidateGuestCode } from './guest-code';
import { markGuestPagesDirty, zeroGuestRange } from './guest-page-dirty';
import { MEM_THUNK_CODE_BASE, MEM_THUNK_CODE_SIZE, MEM_PAGETABLE_BASE, MEM_PAGETABLE_SIZE, MEM_GUARD_BASE, MEM_GUARD_SIZE } from '../cpu/emulator-config';

// Page table constants
const PAGE_DIR_ADDR = MEM_PAGETABLE_BASE;
const PAGE_TABLES_ADDR = MEM_PAGETABLE_BASE + 0x1000;
const PAGE_SIZE = 0x1000; // 4KB
const ENTRIES_PER_TABLE = 1024;
const PAGES_PER_TABLE = 1024; // Each PT covers 4MB
const FULL_PD_ENTRIES = 1024; // Always map full 4GB

// PTE/PDE flags
const PTE_PRESENT = 0x01;
const PTE_RW = 0x02;
const PTE_USER = 0x04;
const PTE_DEFAULT = PTE_PRESENT | PTE_RW | PTE_USER; // 0x07
// Accessed + Dirty. The walker sets these to describe USE, not mapping or
// permission — rewriting a PTE that differs only here is not a remap.
const PTE_ACCESSED_DIRTY = 0x60;
// CR0 bits
const CR0_PG = 0x80000000; // Paging enable (bit 31)
const CR0_WP = 0x00010000; // Write protect (bit 16)

export interface ExternalDataPageLease {
    release(): void;
    isCurrent(): boolean;
}

export class PageTableManager {
    private readonly externalDataPages = new Map<number, object>();
    private pagingEnabled = false;
    private totalMemoryBytes = 0;
    private getMemory: () => Uint8Array;
    private getWasmExports: () => any;

    constructor(getMemory: () => Uint8Array, getWasmExports: () => any) {
        this.getMemory = getMemory;
        this.getWasmExports = getWasmExports;
    }

    /**
     * Write page directory + page tables into guest memory.
     * Identity-maps ALL 4GB as Present + RW + User so that only explicitly
     * decommitted pages fault. This matches pre-paging behavior where all
     * memory accesses go directly to the WASM backing store.
     */
    initialize(totalMemoryBytes: number, win9x = false): void {
        if (this.externalDataPages.size !== 0) throw new Error("Release external data views before page-table initialization");
        this.totalMemoryBytes = totalMemoryBytes;
        const mem = this.getMemory();
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

        // The tables must stay inside their reserved window: anything else means the
        // layout moved under us and the PTEs would land in some other region's memory.
        const ptEnd = PAGE_TABLES_ADDR + FULL_PD_ENTRIES * PAGE_SIZE;
        if (PAGE_DIR_ADDR < MEM_PAGETABLE_BASE || ptEnd > MEM_PAGETABLE_BASE + MEM_PAGETABLE_SIZE) {
            throw new Error(
                `PageTableManager: tables 0x${PAGE_DIR_ADDR.toString(16)}-0x${ptEnd.toString(16)} ` +
                `outside reserved window 0x${MEM_PAGETABLE_BASE.toString(16)}+0x${MEM_PAGETABLE_SIZE.toString(16)}`);
        }

        // Zero page directory (4KB)
        mem.fill(0, PAGE_DIR_ADDR, PAGE_DIR_ADDR + PAGE_SIZE);
        // PD + every PT is written below and by the CPU's walker (A/D bits).
        markGuestPagesDirty(PAGE_DIR_ADDR, PAGE_SIZE + FULL_PD_ENTRIES * PAGE_SIZE);

        // Write all 1024 PDEs — each points to a page table
        for (let i = 0; i < FULL_PD_ENTRIES; i++) {
            const ptAddr = PAGE_TABLES_ADDR + i * PAGE_SIZE;
            view.setUint32(PAGE_DIR_ADDR + i * 4, ptAddr | PTE_DEFAULT, true);
        }

        // Write page table entries — identity map full 4GB
        for (let pdIdx = 0; pdIdx < FULL_PD_ENTRIES; pdIdx++) {
            const ptBase = PAGE_TABLES_ADDR + pdIdx * PAGE_SIZE;
            for (let ptIdx = 0; ptIdx < ENTRIES_PER_TABLE; ptIdx++) {
                const physPage = (pdIdx * PAGES_PER_TABLE + ptIdx) * PAGE_SIZE;
                view.setUint32(ptBase + ptIdx * 4, physPage | PTE_DEFAULT, true);
            }
        }

        // NULL guard: unmap pages 0-6 (28KB, 0x00000000-0x00006FFF).
        // On real Windows NT/2000/XP+, the first 64KB is NOACCESS.
        // On Windows 9x the null page was accessible — skip the guard for Win9x
        // games that legitimately write to low addresses (e.g. Reflexive Arcade).
        // We guard up to page 6 max because the bootloader/GDT/IDT/handlers
        // live at 0x7C00-0x8700+ (pages 7-8) and must remain present.
        //
        // `__forceNullGuard` (harness setWorkerFlag, before load_bundle) overrides the Win9x
        // exemption. Without the guard a jump through a NULL pointer does not fault: it
        // executes `add [eax],al` across thousands of zero bytes until it reaches the
        // bootloader, and the crash then reports 0x7c07 with every register and the whole
        // call site long gone. Forcing it converts that into a fault at the offending
        // instruction with the caller's frame still on the stack.
        const forceNullGuard = (globalThis as Record<string, unknown>).__forceNullGuard === true;
        const NULL_GUARD_PAGES = (win9x && !forceNullGuard) ? 0 : 7;
        const pt0Base = PAGE_TABLES_ADDR; // First page table covers 0x00000000-0x003FFFFF
        for (let i = 0; i < NULL_GUARD_PAGES; i++) {
            view.setUint32(pt0Base + i * 4, 0, true); // Clear Present bit
        }

        const ptRegionSize = FULL_PD_ENTRIES * PAGE_SIZE + PAGE_SIZE; // PD + PTs
        Logger.log(LogCategory.SYSTEM,
            `[PageTableManager] Initialized: ${FULL_PD_ENTRIES} page tables (4GB identity-mapped), ` +
            `null guard 0x0-0x${(NULL_GUARD_PAGES * PAGE_SIZE).toString(16)}, ` +
            `PT region 0x${PAGE_DIR_ADDR.toString(16)}-0x${(PAGE_DIR_ADDR + ptRegionSize).toString(16)} ` +
            `(${(ptRegionSize / 1024).toFixed(0)}KB), guest memory=${(totalMemoryBytes / (1024 * 1024)).toFixed(0)}MB`);
    }

    /**
     * Enable x86 paging by setting CR3 and CR0.PG + CR0.WP.
     * Must be called after protected mode + IDT are set up.
     */
    enablePaging(cpu: any): void {
        if (this.pagingEnabled) return;

        // Set CR3 = page directory physical address
        cpu.cr[3] = PAGE_DIR_ADDR;

        cpu.setIdentityPageTableDirectory?.(PAGE_DIR_ADDR);

        // Set CR0.PG (paging) + CR0.WP (write protect for ring 0)
        cpu.cr[0] = (cpu.cr[0] | CR0_PG | CR0_WP) >>> 0;

        const exports = this.getWasmExports();
        if (exports?.full_clear_tlb) {
            exports.full_clear_tlb();
        }

        this.pagingEnabled = true;

        Logger.log(LogCategory.SYSTEM,
            `[PageTableManager] Paging enabled: CR3=0x${PAGE_DIR_ADDR.toString(16)}, ` +
            `CR0=0x${(cpu.cr[0] >>> 0).toString(16)}`);
    }

    /**
     * Internal opt-in mapping over caller-reserved VA and MMIO physical ranges.
     * This creates no Section object and grants no executable/atomic capability.
     */
    mapExternalDataPages(base: number, physical: number, size: number, protection = 4): ExternalDataPageLease {
        const mem = this.getMemory();
        const aligned = (v: number) => Number.isSafeInteger(v) && v >= 0 && v % PAGE_SIZE === 0;
        if (!this.pagingEnabled || !aligned(base) || !aligned(physical) || !aligned(size) || size === 0 ||
            base + size > Math.min(this.totalMemoryBytes, mem.length) ||
            physical < this.totalMemoryBytes || physical + size > 0x100000000 ||
            (protection !== 2 && protection !== 4) || this.externalDataPages.size + size / PAGE_SIZE > 4096 ||
            (base < MEM_PAGETABLE_BASE + MEM_PAGETABLE_SIZE && base + size > MEM_PAGETABLE_BASE)) {
            throw new RangeError("Invalid external data page mapping");
        }
        const first = base / PAGE_SIZE, count = size / PAGE_SIZE;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        for (let i = 0; i < count; i++) {
            if (this.externalDataPages.has(first + i)) throw new Error("External data page overlap");
            const pte = view.getUint32(this._getPteOffset(first + i), true);
            if (((pte & 0xfffff000) >>> 0) !== base + i * PAGE_SIZE) {
                throw new Error("External data mapping requires caller-owned identity VA");
            }
        }
        const token = {}, flags = protection === 4 ? PTE_DEFAULT : PTE_PRESENT | PTE_USER;
        for (let i = 0; i < count; i++) {
            this.externalDataPages.set(first + i, token);
            view.setUint32(this._getPteOffset(first + i), ((physical + i * PAGE_SIZE) | flags) >>> 0, true);
        }
        this.updateDataWriteEligibility(base, size);
        this.getWasmExports()?.full_clear_tlb?.();
        let released = false;
        return {
            isCurrent: () => !released && this.externalDataPages.get(first) === token,
            release: () => {
                if (released) return;
                released = true;
                const current = this.getMemory();
                const currentView = new DataView(current.buffer, current.byteOffset, current.byteLength);
                for (let i = 0; i < count; i++) {
                    if (this.externalDataPages.get(first + i) !== token) continue;
                    const at = this._getPteOffset(first + i);
                    // Retire the old physical frame as well as Present: a later protect
                    // must not resurrect a released external backing.
                    currentView.setUint32(at, ((first + i) * PAGE_SIZE) |
                        (currentView.getUint32(at, true) & 0xfff & ~PTE_PRESENT), true);
                    this.externalDataPages.delete(first + i);
                }
                // Release leaves identity RAM non-present; allocator recommit may zero/reuse it.
                this.updateDataWriteEligibility(base, size);
                this.getWasmExports()?.full_clear_tlb?.();
            },
        };
    }

    private rejectExternalCommit(base: number, size: number): void {
        if (this.externalDataPages.size === 0) return;
        const end = Math.ceil((base + size) / PAGE_SIZE);
        for (let page = Math.floor(base / PAGE_SIZE); page < end; page++) {
            if (this.externalDataPages.has(page)) throw new Error("Release external data mapping before RAM commit");
        }
    }

    private updateDataWriteEligibility(base: number, size: number): void {
        const mem = this.getMemory(), view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const exports = this.getWasmExports(), set = exports?.fastmem_write_map_set_base;
        const start = Math.floor(base / PAGE_SIZE), end = Math.ceil((base + size) / PAGE_SIZE);
        const ramEnd = this.totalMemoryBytes || mem.length;
        let run = start, previous: boolean | undefined;
        const publish = (first: number, last: number, writable: boolean) => {
            if (set) set(first, last - first, writable ? 1 : 0);
            else setWriteMapBase(first * PAGE_SIZE, (last - first) * PAGE_SIZE, writable);
        };
        for (let page = start; page < end; page++) {
            const pte = view.getUint32(this._getPteOffset(page), true);
            const writable = (pte & (PTE_PRESENT | PTE_RW)) === (PTE_PRESENT | PTE_RW) &&
                ((pte & 0xfffff000) >>> 0) === page * PAGE_SIZE &&
                page * PAGE_SIZE < ramEnd && !this.externalDataPages.has(page);
            if (previous !== undefined && writable !== previous) {
                publish(run, page, previous); run = page;
            }
            previous = writable;
        }
        if (previous !== undefined) publish(run, end, previous);
    }

    /**
     * Clear Present bit for pages in range — makes them fault on access.
     * Used by VirtualFree(MEM_DECOMMIT).
     */
    decommitPages(baseAddr: number, sizeBytes: number): void {
        const startPage = (baseAddr >>> 12);
        const endPage = ((baseAddr + sizeBytes + PAGE_SIZE - 1) >>> 12);
        const mem = this.getMemory();
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

        for (let page = startPage; page < endPage; page++) {
            const pteOffset = this._getPteOffset(page);
            const pte = view.getUint32(pteOffset, true);
            // Clear Present bit, keep physical address for recommit
            view.setUint32(pteOffset, pte & ~PTE_PRESENT, true);
        }

        const exports = this.getWasmExports();
        if (exports?.full_clear_tlb) {
            exports.full_clear_tlb();
        }
        // Track 2b Phase W: decommitted pages must fault → drop bit0 (byte-precise slow path).
        setWriteMapBase(baseAddr, sizeBytes, false);

        Logger.verbose(LogCategory.SYSTEM,
            `[PageTableManager] Decommitted ${endPage - startPage} pages at 0x${baseAddr.toString(16)}`);
    }

    /**
     * Set Present + RW + User for pages in range, then zero the memory.
     * For a range being allocated fresh — VirtualAlloc(MEM_RESERVE|MEM_COMMIT) and
     * paging-enable. A commit over pages that may ALREADY be committed must go through
     * `ensurePagesCommitted`, which leaves present pages (and their protection) alone.
     *
     * Zeroing is lazy, like Windows' demand-zero commit: only pages that may hold bytes
     * (guest-page-dirty.ts) are written. `contentsZero` is the caller's guarantee that
     * the whole span already reads zero — a block MemoryManager has just handed out — so
     * not even dirty-marked pages need writing. Either way the span is dirty afterwards:
     * it is committed, and the guest may write it.
     */
    commitPages(baseAddr: number, sizeBytes: number, contentsZero = false): void {
        this.rejectExternalCommit(baseAddr, sizeBytes);
        const startPage = (baseAddr >>> 12);
        const endPage = ((baseAddr + sizeBytes + PAGE_SIZE - 1) >>> 12);
        const mem = this.getMemory();
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

        // A page that is already present and NOT writable is being promoted RO → RW here.
        // That is a protect-class change, not a commit: `setWriteMapBase(.., true)` below
        // marks the whole span base-writable, and that map is consulted per store with no
        // generation guard — so a speculated store would start bypassing the slow path on
        // a page the guest asked to be read-only. Detect it and say so, rather than trusting
        // every future caller to honour the fresh-range contract above.
        let protectionRaised = false;
        let mappingChanged = false;
        for (let page = startPage; page < endPage; page++) {
            const physAddr = page * PAGE_SIZE;
            const pteOffset = this._getPteOffset(page);
            const pte = view.getUint32(pteOffset, true);
            if ((pte & PTE_PRESENT) !== 0 && (pte & PTE_RW) === 0) protectionRaised = true;
            const next = (physAddr | PTE_DEFAULT) >>> 0;
            if (((pte & ~PTE_ACCESSED_DIRTY) >>> 0) === next) continue;
            view.setUint32(pteOffset, next, true);
            mappingChanged = true;
        }

        // A present identity-mapped page becomes readable immediately. RO and RW
        // both have READ_OK; write permission remains the write-map's concern.
        const exports = this.getWasmExports();
        if (protectionRaised) {
            Logger.warn(LogCategory.SYSTEM,
                `[PageTableManager] commitPages raised protection on a present read-only page ` +
                `in 0x${baseAddr.toString(16)}+0x${sizeBytes.toString(16)} — caller should use ` +
                `ensurePagesCommitted`);
        }
        // Only a real mapping change invalidates translations. A commit over pages
        // that already carry exactly this PTE is the common case (MemoryManager
        // commits HEAP eagerly), and a full_clear_tlb there is pure churn on a path
        // a growing heap drives continuously.
        if (mappingChanged && exports?.full_clear_tlb) {
            exports.full_clear_tlb();
        }
        // Track 2b Phase W: committed pages are present + RW → mark base-writable (Rust
        // clamps to the identity-RAM envelope and skips the THUNK_CODE exclusion band).
        setWriteMapBase(baseAddr, sizeBytes, true);

        // Zero memory — Windows guarantees clean pages on recommit. The span may have
        // held guest code before it was decommitted, and full_clear_tlb does not drop
        // compiled blocks, so this JS write needs the §3.1 invalidation like any other.
        invalidateGuestCode(baseAddr, sizeBytes);
        if (!contentsZero) zeroGuestRange(mem, baseAddr, sizeBytes);
        markGuestPagesDirty(baseAddr, sizeBytes);

        Logger.verbose(LogCategory.SYSTEM,
            `[PageTableManager] Committed ${endPage - startPage} pages at 0x${baseAddr.toString(16)}`);
    }

    /**
     * Commit only pages that are not presently mapped (Present bit clear).
     * Zeros newly committed pages; leaves already-present pages untouched.
     * Used when MemoryManager reuses VA after VirtualFree(MEM_DECOMMIT).
     */
    ensurePagesCommitted(baseAddr: number, sizeBytes: number): void {
        this.rejectExternalCommit(baseAddr, sizeBytes);
        const startPage = (baseAddr >>> 12);
        const endPage = ((baseAddr + sizeBytes + PAGE_SIZE - 1) >>> 12);
        const mem = this.getMemory();
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        let recommitted = 0;

        for (let page = startPage; page < endPage; page++) {
            const pteOffset = this._getPteOffset(page);
            const pte = view.getUint32(pteOffset, true);
            if ((pte & PTE_PRESENT) !== 0) continue;

            const physAddr = page * PAGE_SIZE;
            view.setUint32(pteOffset, physAddr | PTE_DEFAULT, true);
            // Windows: a recommitted page reads zero. Written only if it may not already.
            if (physAddr < mem.length) {
                zeroGuestRange(mem, physAddr, PAGE_SIZE);
                markGuestPagesDirty(physAddr, PAGE_SIZE);
            }
            // Track 2b Phase W: only the pages actually (re)committed here become RW —
            // present pages (possibly RO) are skipped, so mark bit0 per recommitted page.
            setWriteMapBase(physAddr, PAGE_SIZE, true);
            recommitted++;
        }

        if (recommitted === 0) return;

        const exports = this.getWasmExports();
        if (exports?.full_clear_tlb) {
            exports.full_clear_tlb();
        }

        Logger.verbose(LogCategory.SYSTEM,
            `[PageTableManager] ensurePagesCommitted: ${recommitted} pages at 0x${baseAddr.toString(16)}`);
    }

    /**
     * Update PTE flags based on Windows protection constants.
     * Used by VirtualProtect.
     */
    setProtection(baseAddr: number, sizeBytes: number, protect: number): void {
        if (protect !== 1 && protect !== 2 && protect !== 4) {
            const end = Math.ceil((baseAddr + sizeBytes) / PAGE_SIZE);
            for (let page = Math.floor(baseAddr / PAGE_SIZE); page < end; page++) {
                if (this.externalDataPages.has(page)) throw new Error("External data pages support data protection only");
            }
        }
        const PAGE_NOACCESS = 0x01;
        const PAGE_READONLY = 0x02;
        const PAGE_READWRITE = 0x04;
        const PAGE_EXECUTE_READ = 0x20;
        const PAGE_EXECUTE_READWRITE = 0x40;

        let flags: number;
        if (protect === PAGE_NOACCESS) {
            flags = 0; // Not present
        } else if (protect === PAGE_READONLY || protect === PAGE_EXECUTE_READ) {
            flags = PTE_PRESENT | PTE_USER; // Present, read-only
        } else if (protect === PAGE_READWRITE || protect === PAGE_EXECUTE_READWRITE) {
            flags = PTE_DEFAULT; // Present + RW + User
        } else {
            // Default: present + RW for unknown protect values
            flags = PTE_DEFAULT;
        }

        const startPage = (baseAddr >>> 12);
        const endPage = ((baseAddr + sizeBytes + PAGE_SIZE - 1) >>> 12);
        const mem = this.getMemory();
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

        for (let page = startPage; page < endPage; page++) {
            const pteOffset = this._getPteOffset(page);
            const pte = view.getUint32(pteOffset, true);
            if (flags === 0) {
                view.setUint32(pteOffset, pte & ~PTE_PRESENT, true);
            } else {
                // Permission changes preserve the existing backing frame.
                view.setUint32(pteOffset, (pte & 0xfffff000) | flags, true);
            }
        }

        const exports = this.getWasmExports();
        if (exports?.full_clear_tlb) {
            exports.full_clear_tlb();
        }
        // Fast stores require present + RW + identity RAM. A writable external
        // data page must still take the translated/MMIO path.
        this.updateDataWriteEligibility(baseAddr, sizeBytes);
    }

    isRangeAccessible(address: number, size: number, write = false): boolean {
        if (!this.pagingEnabled || size === 0) return true;
        if (!Number.isSafeInteger(address) || !Number.isSafeInteger(size) ||
            address < 0 || size < 0 || address + size > 0x100000000) return false;
        const mem = this.getMemory();
        if (address + size > mem.length) return false;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const required = PTE_PRESENT | (write ? PTE_RW : 0);
        const endPage = Math.ceil((address + size) / PAGE_SIZE);
        for (let page = Math.floor(address / PAGE_SIZE); page < endPage; page++) {
            const offset = this._getPteOffset(page);
            if (offset + 4 > mem.length || (view.getUint32(offset, true) & required) !== required) return false;
        }
        return true;
    }

    hasExternalDataPages(): boolean {
        return this.externalDataPages.size > 0;
    }

    isPagingEnabled(): boolean {
        return this.pagingEnabled;
    }

    syncPagingFromCr0(cr0: number): void {
        this.pagingEnabled = (cr0 & CR0_PG) !== 0;
    }

    /** Harness `footprint`: PTE census over guest RAM (present RW / present RO / not present). */
    pageCensus(): { pagingEnabled: boolean; ramPages: number; presentRw: number; presentRo: number; notPresent: number } {
        const mem = this.getMemory();
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const ramPages = Math.floor(Math.min(this.totalMemoryBytes || mem.length, mem.length) / PAGE_SIZE);
        let presentRw = 0, presentRo = 0, notPresent = 0;
        for (let page = 0; page < ramPages; page++) {
            const pte = view.getUint32(this._getPteOffset(page), true);
            if ((pte & PTE_PRESENT) === 0) notPresent++;
            else if ((pte & PTE_RW) !== 0) presentRw++;
            else presentRo++;
        }
        return { pagingEnabled: this.pagingEnabled, ramPages, presentRw, presentRo, notPresent };
    }

    /**
     * Track 2b Phase W: authoritatively (re)build the fastmem write map from scratch.
     * bit0 (fast-writable) = (page in a writable-RAM region) AND (its PTE is present+RW).
     * The intersection is required: the identity map leaves ROM/THUNK_CODE PTEs RW, and
     * gameplay decommit/VirtualProtect flips individual PTEs — so neither region intent
     * nor PTE state alone is safe. Call this before enabling fastmem writes (a stale or
     * region-only map could fast-write a decommitted or RO sub-page = corruption). Rust
     * clamps to the identity-RAM envelope and skips the THUNK_CODE exclusion band as a
     * backstop. ranges = writable-RAM spans from AddressSpace.getFastWritableRanges().
     */
    rebuildWriteMap(ranges: { base: number; size: number }[]): void {
        const exports = this.getWasmExports();
        if (!exports?.fastmem_write_map_reset) return;
        exports.fastmem_write_map_reset();
        if (exports.fastmem_write_map_set_exclude) {
            exports.fastmem_write_map_set_exclude(
                (MEM_THUNK_CODE_BASE >>> 12) >>> 0,
                ((MEM_THUNK_CODE_BASE + MEM_THUNK_CODE_SIZE) >>> 12) >>> 0,
            );
        }
        const setBase = exports.fastmem_write_map_set_base;
        // Without paging the store fast path is never emitted (fastmem_writes_compile_enabled).
        if (!setBase || !this.pagingEnabled) return;

        const mem = this.getMemory();
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const RW = PTE_PRESENT | PTE_RW;
        for (const { base, size } of ranges) {
            if (size <= 0) continue;
            const startPage = base >>> 12;
            const endPage = (base + size + PAGE_SIZE - 1) >>> 12;
            // Batch contiguous present+RW runs into single FFI calls.
            let runStart = -1;
            for (let page = startPage; page < endPage; page++) {
                const pte = view.getUint32(this._getPteOffset(page), true);
                const writable = (pte & RW) === RW && ((pte & 0xfffff000) >>> 0) === page * PAGE_SIZE &&
                    page * PAGE_SIZE < (this.totalMemoryBytes || mem.length) && !this.externalDataPages.has(page);
                if (writable) {
                    if (runStart < 0) runStart = page;
                } else if (runStart >= 0) {
                    setBase(runStart >>> 0, (page - runStart) >>> 0, 1);
                    runStart = -1;
                }
            }
            if (runStart >= 0) setBase(runStart >>> 0, (endPage - runStart) >>> 0, 1);
        }
    }

    /**
     * Track 2b Phase W safety net. Scans every page the write map has marked base-writable
     * and asserts the one corruption invariant: bit0 == 1 ⇒ the page's PTE is present + RW
     * AND the page is not in the immutable THUNK_CODE band. A violation means a choke point
     * failed to clear bit0 on a decommit / protect-down (silent-corruption class) — a
     * release blocker. Bounded by the highest marked page; a manual verb, not a hot path.
     */
    auditWriteMap(maxReport = 32): {
        maxPage: number;
        base0Pages: number;
        danger: number;
        samples: { page: string; byte: number; pte: string; reason: string }[];
    } | null {
        const exports = this.getWasmExports();
        if (!exports?.fastmem_write_map_get) return null;
        const maxPage = exports.fastmem_write_map_max_page
            ? (exports.fastmem_write_map_max_page() >>> 0)
            : 0;
        const mem = this.getMemory();
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const RW = PTE_PRESENT | PTE_RW;
        const thunkLo = MEM_THUNK_CODE_BASE >>> 12;
        const thunkHi = (MEM_THUNK_CODE_BASE + MEM_THUNK_CODE_SIZE) >>> 12;
        let danger = 0;
        let base0Pages = 0;
        const samples: { page: string; byte: number; pte: string; reason: string }[] = [];
        for (let page = 0; page <= maxPage; page++) {
            const b = exports.fastmem_write_map_get(page) >>> 0;
            if ((b & 1) === 0) continue; // only bit0-set pages can fast-write
            base0Pages++;
            const pte = view.getUint32(this._getPteOffset(page), true) >>> 0;
            const writable = (pte & RW) === RW;
            const inThunk = page >= thunkLo && page < thunkHi;
            const nonidentity = ((pte & 0xfffff000) >>> 0) !== page * PAGE_SIZE;
            if (!writable || inThunk || nonidentity) {
                danger++;
                if (samples.length < maxReport) {
                    samples.push({
                        page: '0x' + (page * PAGE_SIZE).toString(16),
                        byte: b,
                        pte: '0x' + pte.toString(16),
                        reason: inThunk ? 'THUNK_CODE' : nonidentity ? 'NONIDENTITY' : ((pte & PTE_PRESENT) ? 'READONLY' : 'NOT_PRESENT'),
                    });
                }
            }
        }
        return { maxPage, base0Pages, danger, samples };
    }

    /**
     * Calculate the byte offset in guest memory of the PTE for a given page number.
     * Always valid for pages 0..1048575 (full 4GB / 4KB).
     */
    private _getPteOffset(pageNumber: number): number {
        const pdIndex = (pageNumber >>> 10); // pageNumber / 1024
        const ptIndex = pageNumber & 0x3FF;  // pageNumber % 1024
        return PAGE_TABLES_ADDR + pdIndex * PAGE_SIZE + ptIndex * 4;
    }
}
