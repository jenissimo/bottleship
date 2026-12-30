import { Logger, LogCategory } from "../logger";
import {
    MEM_HEAP_BASE,
    MEM_HEAP_SIZE,
    MEM_SURFACE_BASE,
    MEM_HEAP_HIGH_BASE,
    MEM_SURFACE_SIZE,
    MEM_THUNK_CODE_BASE,
    MEM_THUNK_CODE_SIZE,
    MEM_THUNK_DATA_BASE,
    MEM_THUNK_DATA_SIZE,
    MEM_GUARD_BASE,
    MEM_GUARD_SIZE,
    MEM_ROM_BASE,
    MEM_ROM_SIZE,
} from "../cpu/emulator-config";
import { markGuestPagesDirty, zeroGuestRange } from "./guest-page-dirty";

export type RegionKind =
    | "LOW_MEM"
    | "HEAP"
    | "HEAP_HIGH"
    | "SURFACE"
    | "THUNK_CODE"
    | "THUNK_DATA"
    | "CALLBACK_STUB"
    | "SPIN_LOOP"
    | "ROM"
    | "OPFS"
    | "BORROWED"
    | "RESERVED";

export type RegionPerms = "r" | "rw" | "rx" | "rwx" | "noaccess";

export interface RegionEntry {
    id: number;
    base: number;
    size: number;
    perms: RegionPerms;
    kind: RegionKind;
    owner?: string;
    tag?: string;
    allowOverlap?: boolean;
    skipOverlapCheck?: boolean;
    /** Protection fragments retain their original allocation identity and bounds. */
    allocationId?: number;
    allocationBase?: number;
    allocationSize?: number;
    allocationPerms?: RegionPerms;
    allocationProtect?: number;
    /** Exact Win32 protection flags when supplied by the virtual-memory API. */
    protection?: number;
}

interface LayoutBucket {
    base: number;
    size: number;
    perms: RegionPerms;
    kind: RegionKind;
    owner?: string;
    tag?: string;
    allowOverlap?: boolean;
}

// ── fastmem write map (bit0 = base-writable) ──────────────────────
// Best-effort, never throws (AddressSpace stays usable in isolated tests). Sets/clears
// bit0 over a byte range. The Rust setter authoritatively
// clamps SET to the identity-RAM envelope (< ram, above low-mem, outside the guard zone),
// so an over-wide range is safe; callers still gate SET on writable-RAM kind + perms so
// non-RAM regions (ROM/THUNK_CODE/CALLBACK_STUB/…) never get marked.
const WRITE_MAP_FAST_KINDS: ReadonlySet<RegionKind> = new Set<RegionKind>([
    "HEAP",
    "HEAP_HIGH",
    "SURFACE",
    "THUNK_DATA",
]);

export function isWriteMapFastRegion(kind: RegionKind, perms: RegionPerms): boolean {
    return WRITE_MAP_FAST_KINDS.has(kind) && (perms === "rw" || perms === "rwx");
}

export function setWriteMapBase(base: number, size: number, writable: boolean): void {
    if (size <= 0) return;
    try {
        const exports = (globalThis as any).preemption?.getWasmExports?.();
        const fn = exports?.fastmem_write_map_set_base;
        if (!fn) return;
        const startPage = base >>> 12;
        const endPage = (base + size + 0xfff) >>> 12; // ceil to whole pages
        const count = endPage - startPage;
        if (count <= 0) return;
        fn(startPage >>> 0, count >>> 0, writable ? 1 : 0);
    } catch {
        // Optional; the store fast path is default-OFF and byte-precise on the slow path.
    }
}

export class AddressSpace {
    private regions: RegionEntry[] = [];
    private nextRegionId = 1;
    private mem8: Uint8Array | null = null;
    private layoutBucketMap: Map<RegionKind, RegionEntry> = new Map();

    /** Called after protect(), releaseRegion() and decommit with the affected range. The
     *  NtQueryInformationThread stub's writable-stack proof is dropped here (Scheduler). */
    // @transient(wired by the worker for the live process; a restore keeps the same instance)
    onAccessChange: ((base: number, size: number) => void) | null = null;

    constructor(private readonly memoryGetter: () => Uint8Array) {
        this.syncMemoryView();
        this.ensureLowMemRegion(0x00100000);
    }

    private syncMemoryView(): void {
        this.mem8 = this.memoryGetter();
    }

    getMemory(): Uint8Array {
        if (!this.mem8) {
            this.syncMemoryView();
        }
        return this.mem8!;
    }

    reset(): void {
        this.regions = [];
        this.invalidateRegionIndex();
        this.nextRegionId = 1;
        this.layoutBucketMap.clear();
        this.growthRefusedAt.clear();
        this.ensureLowMemRegion(0x00100000);
    }

    captureState(): { nextRegionId: number; regions: RegionEntry[]; buckets: Array<[RegionKind, number]> } {
        return {
            nextRegionId: this.nextRegionId,
            regions: this.regions.map(r => ({ ...r })),
            buckets: [...this.layoutBucketMap].map(([kind, r]) => [kind, r.id]),
        };
    }

    restoreState(state: { nextRegionId: number; regions: RegionEntry[]; buckets: Array<[RegionKind, number]> }): void {
        for (const r of this.regions) setWriteMapBase(r.base, r.size, false);
        this.regions = state.regions.map(r => ({ ...r }));
        this.nextRegionId = state.nextRegionId;
        const byId = new Map(this.regions.map(r => [r.id, r]));
        this.layoutBucketMap.clear();
        for (const [kind, id] of state.buckets) {
            const r = byId.get(id);
            if (!r) throw new Error(`address space: layout bucket ${kind} names missing region ${id}`);
            this.layoutBucketMap.set(kind, r);
        }
        this.invalidateRegionIndex();
        for (const r of this.regions) {
            if (isWriteMapFastRegion(r.kind, r.perms)) setWriteMapBase(r.base, r.size, true);
        }
    }

    registerRegion(entry: Omit<RegionEntry, "id">): number {
        const newEntry: RegionEntry = {
            ...entry,
            id: this.nextRegionId++,
        };

        const conflict = newEntry.skipOverlapCheck ? undefined : this.regions.find(other =>
            this.overlaps(other.base, other.size, newEntry.base, newEntry.size) &&
            !other.allowOverlap &&
            !newEntry.allowOverlap
        );
        if (conflict) {
            const msg = `AddressSpace: region overlap detected (${entry.kind} @ 0x${entry.base.toString(16)}..${(entry.base + entry.size).toString(16)}) conflicts with ${conflict.kind} @ 0x${conflict.base.toString(16)}..${(conflict.base + conflict.size).toString(16)}`;
            Logger.error(LogCategory.SYSTEM, msg);
            throw new Error(msg);
        }

        newEntry.allocationId ??= newEntry.id;
        newEntry.allocationBase ??= newEntry.base;
        newEntry.allocationSize ??= newEntry.size;
        newEntry.allocationPerms ??= newEntry.perms;
        if (entry.allocationId === undefined) newEntry.allocationProtect ??= newEntry.protection;
        this.regions.push(newEntry);
        this.noteRegionAdded(newEntry);
        if (entry.owner === "Layout") {
            this.layoutBucketMap.set(entry.kind, newEntry);
        } else if (entry.owner !== "PELoader") {
            // A registered region (ROM file, VirtualAlloc block, HLE image) is about to be
            // written by its owner: its pages no longer count as known-zero. The PE loader
            // marks its images itself, after zeroing them, so a never-touched .bss is not
            // written just because the image was mapped (PELoader.clearImageRegion).
            markGuestPagesDirty(newEntry.base, newEntry.size);
        }
        // Seed bit0 for writable-RAM regions (HEAP/SURFACE/THUNK_DATA);
        // clear for everything else so a re-registered VA can't inherit a stale fast bit.
        setWriteMapBase(newEntry.base, newEntry.size, isWriteMapFastRegion(newEntry.kind, newEntry.perms));
        return newEntry.id;
    }

    /**
     * Drop a region record. This is JS-side bookkeeping only: it clears no PTE, so
     * every page in the range stays present and identity-mapped and a fastmem-speculated
     * load over it stays architecturally correct (it reads freed-but-mapped memory, which
     * is what real hardware does until the OS decommits). The accessibility change that
     * CAN invalidate speculation — MEM_DECOMMIT / protect-down — goes through
     * PageTableManager, which clears the TLB and drops the affected pages' write-map bit.
     *
     * So: no fastmem-generation bump here. That generation is global — one bump
     * deoptimises the whole compiled working set — and a loading game frees non-HEAP
     * blocks many times a second, which is a rate that keeps the JIT permanently cold.
     */
    releaseRegion(base: number): boolean {
        const root = this.regions.find(region => region.base === base && region.owner !== "Layout");
        if (!root) return false;
        const id = root.allocationId ?? root.id;
        const removed = this.regions.filter(region => region.owner !== "Layout" &&
            (region.allocationId ?? region.id) === id);
        this.regions = this.regions.filter(region => !removed.includes(region));
        for (const region of removed) {
            this.noteRegionRemoved(region);
            setWriteMapBase(region.base, region.size, false);
            this.onAccessChange?.(region.base, region.size);
        }
        return true;
    }

    /**
     * Non-Layout regions that intersect [base, base+size).
     *
     * `releaseRegion` keys on an EXACT base, which is only the reload-in-place case. A
     * PE image whose VA the module registry has recycled can be handed a base BELOW a
     * record an unloaded image left behind, so the stale region sits INSIDE the new
     * span and the exact-base drop misses it — the mapping then fails the overlap check
     * and LoadLibrary answers ERROR_MOD_NOT_FOUND for a DLL that is present.
     */
    findRegionsIntersecting(base: number, size: number): RegionEntry[] {
        return this.regions.filter(r =>
            r.owner !== "Layout" && this.overlaps(r.base, r.size, base, size));
    }

    mapRegion(base: number, size: number, perms: RegionPerms, kind: RegionKind, owner?: string, tag?: string): number {
        return this.registerRegion({ base, size, perms, kind, owner, tag });
    }

    /** Writable-RAM region spans, the region-intent half of the
     *  write-map bit0 (intersected with per-PTE present+RW by PageTableManager). */
    getFastWritableRanges(): { base: number; size: number }[] {
        return this.regions
            .filter(r => isWriteMapFastRegion(r.kind, r.perms))
            .map(r => ({ base: r.base, size: r.size }));
    }

    protect(base: number, size: number, perms: RegionPerms, protection?: number): boolean {
        if (!Number.isSafeInteger(base) || !Number.isSafeInteger(size) || base < 0 || size <= 0 ||
            base + size > 0x100000000) return false;
        let first = this.getRegion(base);
        if (!first) return false;
        const end = base + size;
        const allocationBase = first.allocationBase ?? first.base;
        const allocationSize = first.allocationSize ?? first.size;
        if (base < allocationBase || end > allocationBase + allocationSize) return false;

        // A heap layout intentionally has no per-HeapAlloc records. Materialize its
        // protection spans only when needed; the Layout bucket stays a coarse fallback.
        if (first.owner === "Layout") {
            const shadow: RegionEntry = { ...first, id: this.nextRegionId++,
                owner: "Protection", allowOverlap: true, skipOverlapCheck: true };
            this.regions.push(shadow);
            first = shadow;
        }
        const allocationId = first.allocationId ?? first.id;
        const affected = this.regions.filter(region => region.owner !== "Layout" &&
            (region.allocationId ?? region.id) === allocationId &&
            region.base < end && region.base + region.size > base);
        let covered = base;
        for (const region of [...affected].sort((a, b) => a.base - b.base)) {
            if (region.base > covered) return false;
            covered = Math.max(covered, Math.min(end, region.base + region.size));
        }
        if (covered < end) return false;
        const replacements: RegionEntry[] = [];
        const fragment = (region: RegionEntry, start: number, stop: number, changed = false): void => {
            if (stop <= start) return;
            replacements.push({
                ...region, id: this.nextRegionId++, base: start, size: stop - start,
                perms: changed ? perms : region.perms,
                protection: changed ? protection : region.protection,
            });
        };
        for (const region of affected) {
            fragment(region, region.base, Math.min(base, region.base + region.size));
            fragment(region, Math.max(base, region.base), Math.min(end, region.base + region.size), true);
            fragment(region, Math.max(end, region.base), region.base + region.size);
        }
        this.regions = this.regions.filter(region => !affected.includes(region));
        this.regions.push(...replacements);

        // Coalesce equal siblings, while keeping the allocation's original identity.
        const siblings = this.regions.filter(region => region.owner !== "Layout" &&
            (region.allocationId ?? region.id) === allocationId).sort((a, b) => a.base - b.base);
        for (let i = 1; i < siblings.length; i++) {
            const left = siblings[i - 1]!, right = siblings[i]!;
            if (left.base + left.size === right.base && left.perms === right.perms &&
                left.protection === right.protection) {
                left.size += right.size;
                this.regions.splice(this.regions.indexOf(right), 1);
                siblings.splice(i--, 1);
            }
        }
        // Membership and lengths changed together; rebuild lazily on the next query.
        this.invalidateRegionIndex();
        setWriteMapBase(base, size, isWriteMapFastRegion(first.kind, perms));
        this.onAccessChange?.(base, size);
        return true;
    }

    initializeLayout(totalLinearSize: number, tailGuardSize = 0): void {
        const ramEnd = Math.min(totalLinearSize, this.getMemorySize());
        const linearSize = ramEnd - tailGuardSize;
        if (linearSize <= 0) {
            Logger.warn(LogCategory.SYSTEM, "AddressSpace: initializeLayout called with zero memory size");
            return;
        }

        this.layoutBucketMap.clear();

        const layoutBuckets: LayoutBucket[] = [];

        // HEAP: Main application heap (configurable via emulator-config.ts)
        const heapBase = MEM_HEAP_BASE;
        const heapLimit = Math.min(linearSize, MEM_HEAP_BASE + MEM_HEAP_SIZE);
        layoutBuckets.push({
            base: heapBase,
            size: Math.max(0, heapLimit - heapBase),
            perms: "rw",
            kind: "HEAP",
            owner: "Layout",
            tag: "heap",
            allowOverlap: true,
        });

        // THUNK_CODE: Executable thunk stubs
        // allowOverlap: true to allow ThunkMemoryManager sub-regions (CALLBACK_STUB, SPIN_LOOP, etc.)
        const thunkBase = MEM_THUNK_CODE_BASE;
        const thunkLimit = Math.min(linearSize, MEM_THUNK_CODE_BASE + MEM_THUNK_CODE_SIZE);
        layoutBuckets.push({
            base: thunkBase,
            size: Math.max(0, thunkLimit - thunkBase),
            perms: "rx",
            kind: "THUNK_CODE",
            owner: "Layout",
            tag: "thunk-code-bucket",
            allowOverlap: true,  // allow ThunkMemoryManager sub-regions
        });

        // THUNK_DATA: Thunk-related data structures
        const thunkDataBase = MEM_THUNK_DATA_BASE;
        const thunkDataLimit = Math.min(linearSize, MEM_THUNK_DATA_BASE + MEM_THUNK_DATA_SIZE);
        layoutBuckets.push({
            base: thunkDataBase,
            size: Math.max(0, thunkDataLimit - thunkDataBase),
            perms: "rw",
            kind: "THUNK_DATA",
            owner: "Layout",
            tag: "thunk-data-bucket",
            allowOverlap: true,  // Allow sub-allocations
        });

        // GUARD: Red zone between THUNK and MODULES. Its upper half also hosts the
        // page directory + page tables (MEM_PAGETABLE_BASE) — NOACCESS to the guest,
        // written only by PageTableManager's raw accessors and the CPU's page walker.
        const guardBase = MEM_GUARD_BASE;
        const guardLimit = Math.min(linearSize, MEM_GUARD_BASE + MEM_GUARD_SIZE);
        if (guardLimit > guardBase) {
            layoutBuckets.push({
                base: guardBase,
                size: guardLimit - guardBase,
                perms: "noaccess",
                kind: "RESERVED",
                owner: "Layout",
                tag: "thunk-module-guard",
            });
        }

        // MODULES/ROM: PE executables and DLLs
        const moduleBase = MEM_ROM_BASE;
        const moduleLimit = Math.min(linearSize, MEM_ROM_BASE + MEM_ROM_SIZE);
        layoutBuckets.push({
            base: moduleBase,
            size: Math.max(0, moduleLimit - moduleBase),
            perms: "r",
            kind: "ROM",
            owner: "Layout",
            tag: "modules",
            allowOverlap: true,  // PE modules can load at different addresses
        });

        // SURFACE_PIXELS: DirectDraw surface pixel data — placed LAST so it can
        // expand via expandLayoutBucket toward end-of-RAM when texture-heavy games
        // (Natalie Brooks hidden-object) exhaust the default budget.
        const surfaceBase = MEM_SURFACE_BASE;
        const surfaceLimit = Math.min(linearSize, MEM_SURFACE_BASE + MEM_SURFACE_SIZE);
        layoutBuckets.push({
            base: surfaceBase,
            size: Math.max(0, surfaceLimit - surfaceBase),
            perms: "rw",
            kind: "SURFACE",
            owner: "Layout",
            tag: "surface-pool",
            allowOverlap: true,
        });

        // HEAP_HIGH: heap overflow above the fixed 1GB layout, present only when the
        // bundle asked for more RAM than the layout spans. See MEM_HEAP_HIGH_BASE.
        if (linearSize > MEM_HEAP_HIGH_BASE) {
            layoutBuckets.push({
                base: MEM_HEAP_HIGH_BASE,
                size: linearSize - MEM_HEAP_HIGH_BASE,
                perms: "rw",
                kind: "HEAP_HIGH",
                owner: "Layout",
                tag: "heap-high",
                allowOverlap: true,
            });
        }

        for (const bucket of layoutBuckets) {
            if (bucket.size > 0) {
                this.registerRegion(bucket);
            }
        }

        if (tailGuardSize) {
            this.registerRegion({
                base: linearSize,
                size: tailGuardSize,
                perms: "noaccess",
                kind: "RESERVED",
                owner: "CPU",
                tag: "cpu-ram-tail",
            });
        }
    }

    private ensureLowMemRegion(size: number): void {
        if (size <= 0) return;

        const existing = this.regions.find(region => region.kind === "LOW_MEM");
        if (existing) {
            existing.size = size;
            existing.allocationSize = size;
            existing.perms = "rw";
            // A non-bucket region's `size` is baked into the index's prefix-max end, which the
            // index holds by VALUE (unlike `perms`/bucket sizes, read live through the
            // reference). Resizing one in place therefore has to drop the index.
            this.invalidateRegionIndex();
            return;
        }

        this.registerRegion({
            base: 0,
            size,
            perms: "rw",
            kind: "LOW_MEM",
            owner: "AddressSpace",
            tag: "reserved-low",
            allowOverlap: false,
        });
    }

    validateRange(address: number, size: number, requiredPerms: string = "rw"): boolean {
        if (!Number.isSafeInteger(address) || !Number.isSafeInteger(size) ||
            address < 0 || size < 0 || address + size > 0x100000000) return false;
        const end = address + size;
        if (size === 0) {
            const region = this.findNarrowestContaining(address, address);
            return !!region && region.perms !== "noaccess" &&
                (!requiredPerms.includes("w") || region.perms.includes("w")) &&
                (!requiredPerms.includes("x") || region.perms.includes("x"));
        }
        const sole = this.soleRegion(address, end);
        if (sole !== AddressSpace.SEVERAL) return sole !== undefined && AddressSpace.permits(sole, requiredPerms);
        const regions = this.intersectingRegions(address, end);
        // Even a range that fits a coarse bucket may cross a narrower protected span.
        // Check each effective segment; no bucket can hide a RO/NOACCESS sub-page.
        const boundaries = [address, end];
        for (const region of regions) {
            if (region.base > address && region.base < end) boundaries.push(region.base);
            const stop = region.base + region.size;
            if (stop > address && stop < end) boundaries.push(stop);
        }
        boundaries.sort((a, b) => a - b);
        for (let i = 0; i < boundaries.length - 1; i++) {
            if (i > 0 && boundaries[i] === boundaries[i - 1]) continue;
            const point = boundaries[i]!;
            let best: RegionEntry | undefined;
            for (const region of regions) {
                if (point < region.base || point >= region.base + region.size) continue;
                if (!best || this.preferRegion(region, best)) best = region;
            }
            if (!best || !AddressSpace.permits(best, requiredPerms)) return false;
        }
        return regions.length > 0;
    }

    private static permits({ perms }: RegionEntry, required: string): boolean {
        if (perms === "rw" && required === "rw") return true;
        return perms !== "noaccess" && (!required.includes("r") || perms.includes("r")) &&
            (!required.includes("w") || perms.includes("w")) && (!required.includes("x") || perms.includes("x"));
    }

    private static readonly SEVERAL = {} as RegionEntry;

    private static readonly PAGE_MEMO_SLOTS = 256;
    /** What soleRegion answers for a whole page. When that is one region (or none), every region that touches the
     *  page covers all of it, so the answer holds for any part of the page too. Emptied by every change of the map. */
    private readonly pageMemoKeys = new Int32Array(AddressSpace.PAGE_MEMO_SLOTS).fill(-1);
    private readonly pageMemoRegions: (RegionEntry | undefined)[] = new Array(AddressSpace.PAGE_MEMO_SLOTS).fill(undefined);

    private forgetPages(): void {
        this.pageMemoKeys.fill(-1);
    }

    /** The one region whose permissions hold for all of a range, or SEVERAL when one begins or ends inside of it. */
    private soleRegion(start: number, end: number): RegionEntry | undefined {
        const page = start >>> 12;
        if ((end - 1) >>> 12 !== page) return this.findSoleRegion(start, end);
        const slot = page & (AddressSpace.PAGE_MEMO_SLOTS - 1);
        if (this.pageMemoKeys[slot] !== page) {
            this.pageMemoRegions[slot] = this.findSoleRegion(page * 4096, (page + 1) * 4096);
            this.pageMemoKeys[slot] = page;
        }
        const region = this.pageMemoRegions[slot];
        return region === AddressSpace.SEVERAL ? this.findSoleRegion(start, end) : region;
    }

    private findSoleRegion(start: number, end: number): RegionEntry | undefined {
        if (!this.idxBuilt) this.rebuildRegionIndex();
        const { SEVERAL } = AddressSpace, { idxBuckets: buckets, idxRecent: recent, idxSorted: sorted, idxMaxEnd: maxEnd, idxRemoved: removed } = this;
        let best: RegionEntry | undefined;
        for (let i = 0; i < buckets.length; i++) if ((best = this.narrower(best, buckets[i]!, start, end)) === SEVERAL) return best;
        for (let i = 0; i < recent.length; i++) if ((best = this.narrower(best, recent[i]!, start, end)) === SEVERAL) return best;
        let lo = 0, hi = sorted.length - 1, last = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (sorted[mid]!.base < end) { last = mid; lo = mid + 1; } else hi = mid - 1;
        }
        for (let i = last; i >= 0 && maxEnd[i]! > start; i--) {
            if (removed.size !== 0 && removed.has(sorted[i]!.id)) continue;
            if ((best = this.narrower(best, sorted[i]!, start, end)) === SEVERAL) return best;
        }
        return best;
    }

    private narrower(best: RegionEntry | undefined, region: RegionEntry, start: number, end: number): RegionEntry | undefined {
        const stop = region.base + region.size;
        if (region.base >= end || stop <= start) return best;
        if (region.base > start || stop < end) return AddressSpace.SEVERAL;
        return !best || this.preferRegion(region, best) ? region : best;
    }

    private preferRegion(candidate: RegionEntry, current: RegionEntry): boolean {
        // Equal-size actual mappings override their Layout container.
        return candidate.size < current.size ||
            (candidate.size === current.size && current.owner === "Layout" && candidate.owner !== "Layout");
    }

    /** Indexed intersection query: costs only the few real mappings near the range. */
    private intersectingRegions(start: number, end: number): RegionEntry[] {
        if (!this.idxBuilt) this.rebuildRegionIndex();
        const result: RegionEntry[] = [];
        const consider = (region: RegionEntry): void => {
            if (region.base <= end && region.base + region.size >= start &&
                (start === end || (region.base < end && region.base + region.size > start))) result.push(region);
        };
        for (const region of this.idxBuckets) consider(region);
        for (const region of this.idxRecent) consider(region);
        let lo = 0, hi = this.idxSorted.length - 1, last = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (this.idxSorted[mid]!.base <= end) { last = mid; lo = mid + 1; } else hi = mid - 1;
        }
        for (let i = last; i >= 0; i--) {
            if (this.idxMaxEnd[i]! < start) break;
            const region = this.idxSorted[i]!;
            if (!this.idxRemoved.has(region.id)) consider(region);
        }
        return result;
    }

    // ── stabbing index ────────────────────────────────────────────────────────
    // validateRange is the mandated check on EVERY guest-supplied pointer, so it runs
    // hundreds of times per frame (two per D3D draw). A linear sweep makes that O(regions),
    // and `regions` scales with the game's surface count — a loaded Half-Life level
    // registers ~1900 of them, so the sweep, not the work it guards, became the cost.
    //
    // Split so the standard interval prune actually prunes: layout buckets span the whole
    // address space by design, and a prefix-max over a set containing them never terminates
    // early. They are few (one per kind) and checked directly; everything else is sorted by
    // base with a prefix max end, which for the near-disjoint real regions stops after a
    // couple of steps.
    //
    // The index holds REFERENCES, so `perms` (mutated by protect) and a bucket's `size`
    // (mutated by expandLayoutBucket) are always read live. Only MEMBERSHIP is cached —
    // which is why noteRegionAdded/noteRegionRemoved/invalidateRegionIndex belong at exactly
    // the three sites that add or remove a region, and nowhere else. Miss one and the index
    // answers from a stale membership; tools/tests/address-space-validate-range.test.ts
    // differences it against the sweep it replaced and fails on each such omission.
    //
    // The rebuild is AMORTIZED, not per-mutation: MemoryManager registers and releases
    // regions in tight alloc/free loops, and an O(n log n) sort on each one would trade a
    // per-draw cost for a per-allocation one. Recent additions are held in a short unsorted
    // list and removals as tombstones; both are folded in only once REBUILD_THRESHOLD of
    // them accumulate, which bounds the linear part of a query as well.
    private idxBuilt = false;
    private idxBuckets: RegionEntry[] = [];
    private idxSorted: RegionEntry[] = [];
    private idxMaxEnd = new Float64Array(0);
    /** Registered since the last build — scanned linearly, capped by REBUILD_THRESHOLD. */
    private idxRecent: RegionEntry[] = [];
    /** Released since the last build; the sorted array still holds them, so queries skip these. */
    private idxRemoved: Set<number> = new Set();
    private static readonly REBUILD_THRESHOLD = 64;

    /** Record a membership change. Cheap; the sort happens only when the deltas pile up. */
    private noteRegionAdded(entry: RegionEntry): void {
        this.forgetPages();
        if (!this.idxBuilt) return;                 // nothing built yet — nothing to patch
        this.idxRecent.push(entry);
        this.maybeRebuildRegionIndex();
    }

    private noteRegionRemoved(entry: RegionEntry): void {
        this.forgetPages();
        if (!this.idxBuilt) return;
        const i = this.idxRecent.indexOf(entry);
        if (i >= 0) this.idxRecent.splice(i, 1);
        else this.idxRemoved.add(entry.id);
        this.maybeRebuildRegionIndex();
    }

    private maybeRebuildRegionIndex(): void {
        if (this.idxRecent.length + this.idxRemoved.size >= AddressSpace.REBUILD_THRESHOLD) {
            this.rebuildRegionIndex();
        }
    }

    private invalidateRegionIndex(): void {
        this.forgetPages();
        this.idxBuilt = false;
        this.idxRecent.length = 0;
        this.idxRemoved.clear();
    }

    private rebuildRegionIndex(): void {
        const buckets: RegionEntry[] = [];
        const sorted: RegionEntry[] = [];
        for (const r of this.regions) (r.owner === "Layout" ? buckets : sorted).push(r);
        sorted.sort((a, b) => a.base - b.base);
        const maxEnd = new Float64Array(sorted.length);
        let m = -Infinity;
        for (let i = 0; i < sorted.length; i++) {
            const e = sorted[i].base + sorted[i].size;
            if (e > m) m = e;
            maxEnd[i] = m;
        }
        this.idxBuckets = buckets;
        this.idxSorted = sorted;
        this.idxMaxEnd = maxEnd;
        this.idxRecent.length = 0;
        this.idxRemoved.clear();
        this.idxBuilt = true;
    }

    /** Narrowest region wholly containing [start, end). Identical result to a full sweep. */
    private findNarrowestContaining(start: number, end: number): RegionEntry | undefined {
        if (!this.idxBuilt) this.rebuildRegionIndex();
        let best: RegionEntry | undefined;
        const consider = (r: RegionEntry): void => {
            if (start < r.base || end > r.base + r.size) return;
            if (!best || this.preferRegion(r, best)) best = r;
        };
        const buckets = this.idxBuckets;
        for (let i = 0; i < buckets.length; i++) consider(buckets[i]);
        const recent = this.idxRecent;
        for (let i = 0; i < recent.length; i++) consider(recent[i]);

        const sorted = this.idxSorted;
        const maxEnd = this.idxMaxEnd;
        const removed = this.idxRemoved;
        const anyRemoved = removed.size > 0;
        // Last entry with base <= start; everything after it starts too late to contain start.
        let lo = 0, hi = sorted.length - 1, last = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (sorted[mid].base <= start) { last = mid; lo = mid + 1; } else { hi = mid - 1; }
        }
        for (let i = last; i >= 0; i--) {
            // Containment needs base + size >= end; maxEnd is the best any 0..i can offer.
            if (maxEnd[i] < end) break;
            const r = sorted[i];
            if (anyRemoved && removed.has(r.id)) continue;
            consider(r);
        }
        return best;
    }

    getLayoutBucket(kind: RegionKind): RegionEntry | null {
        return this.layoutBucketMap.get(kind) ?? null;
    }

    /** Where each bucket's growth was last refused. A full bucket is refused on every allocation
     *  that spills out of it, so only a new obstacle is worth a line. */
    private readonly growthRefusedAt = new Map<RegionKind, number>();

    private refuseGrowth(kind: RegionKind, at: number, reason: () => string): 0 {
        if (this.growthRefusedAt.get(kind) !== at) {
            this.growthRefusedAt.set(kind, at);
            Logger.warn(LogCategory.SYSTEM, `expandLayoutBucket: ${reason()}`);
        }
        return 0;
    }

    /**
     * Dynamically expand a layout bucket to accommodate larger allocations.
     * Returns the new size on success, or 0 if expansion failed.
     */
    expandLayoutBucket(kind: RegionKind, requestedSize: number): number {
        const bucket = this.layoutBucketMap.get(kind);
        if (!bucket) {
            Logger.warn(LogCategory.SYSTEM, `expandLayoutBucket: bucket ${kind} not found`);
            return 0;
        }

        const currentEnd = bucket.base + bucket.size;
        const newEnd = bucket.base + requestedSize;
        const expansionSize = newEnd - currentEnd;

        if (expansionSize <= 0) {
            return bucket.size;
        }

        const maxMemorySize = this.getMemorySize();
        if (newEnd > maxMemorySize) {
            return this.refuseGrowth(kind, maxMemorySize, () =>
                `${kind} expansion exceeds total memory (0x${newEnd.toString(16)} > 0x${maxMemorySize.toString(16)})`);
        }

        // A layout bucket may not grow into the layout bucket above it. Every layout bucket
        // carries allowOverlap (its sub-allocations are not registered individually), so the
        // conflict filter below is blind to them — and SURFACE, the one bucket whose whole
        // design is to grow upward, now has HEAP_HIGH immediately above it.
        let ceiling = maxMemorySize;
        for (const other of this.layoutBucketMap.values()) {
            if (other.id !== bucket.id && other.base >= currentEnd && other.base < ceiling) {
                ceiling = other.base;
            }
        }
        if (newEnd > ceiling) {
            return this.refuseGrowth(kind, ceiling, () =>
                `${kind} expansion blocked by the layout bucket at ` +
                `0x${ceiling.toString(16)} (wanted 0x${newEnd.toString(16)})`);
        }

        const conflicts = this.regions.filter(other =>
            other.id !== bucket.id &&
            !other.allowOverlap &&
            this.overlaps(currentEnd, expansionSize, other.base, other.size)
        );

        if (conflicts.length > 0) {
            return this.refuseGrowth(kind, conflicts[0]!.base, () =>
                `${kind} expansion blocked by: ` + conflicts.map(c =>
                    `${c.kind}@0x${c.base.toString(16)}-0x${(c.base + c.size).toString(16)}`
                ).join(", "));
        }

        const oldSize = bucket.size;
        bucket.size = requestedSize;
        bucket.allocationSize = requestedSize;
        this.forgetPages();

        Logger.log(LogCategory.SYSTEM,
            `[AddressSpace] Expanded ${kind} bucket: 0x${bucket.base.toString(16)}..0x${newEnd.toString(16)} ` +
            `(+${(expansionSize / 1024 / 1024).toFixed(1)} MB, total ${(requestedSize / 1024 / 1024).toFixed(1)} MB)`);

        return bucket.size;
    }

    /**
     * Give the top of SURFACE, from `start` up, to HEAP_HIGH, which begins where SURFACE ends.
     * The two buckets stay neighbours and nothing else moves. False when they are not.
     */
    moveSurfaceTopToHeap(start: number): boolean {
        const surface = this.layoutBucketMap.get("SURFACE");
        if (!surface) return false;
        const end = surface.base + surface.size;
        const high = this.layoutBucketMap.get("HEAP_HIGH");
        if (start <= surface.base || start >= end || (high && high.base !== end)) return false;

        surface.size = surface.allocationSize = start - surface.base;
        if (high) {
            high.size = high.allocationSize = high.size + end - start;
            high.base = high.allocationBase = start;
            this.invalidateRegionIndex(); // sorted by base
        } else {
            this.registerRegion({
                base: start, size: end - start, perms: "rw", kind: "HEAP_HIGH",
                owner: "Layout", tag: "heap-high", allowOverlap: true,
            });
        }
        return true;
    }

    /**
     * Find first region by kind (searches all regions, not just layout buckets)
     * Useful for finding THUNK_CODE region created by ThunkMemoryManager
     */
    findRegionByKind(kind: RegionKind): RegionEntry | null {
        return this.regions.find(region => region.kind === kind) ?? null;
    }

    getRegion(address: number): RegionEntry | null {
        return this.findNarrowestContaining(address, address + 1) ?? null;
    }

    getRegions(): RegionEntry[] {
        return [...this.regions];
    }

    logMap(): void {
        const entries = this.getRegions()
            .map(region => {
                return `${region.kind.padEnd(12)} 0x${region.base.toString(16).padStart(8, "0")} 0x${(region.base + region.size).toString(16).padStart(8, "0")} ${region.perms} ${region.owner ?? "unnamed"}`;
            })
            .join("\n");
        Logger.log(LogCategory.SYSTEM, `AddressSpace map:\n${entries}`);
    }

    /**
     * Find the first region that would block a sub-allocation at [base, base+size).
     * Layout buckets and MemoryManager sub-allocations are excluded — only "foreign"
     * non-allowOverlap regions (e.g. PE images mapped by PELoader) are returned.
     */
    findBlockingRegion(base: number, size: number): RegionEntry | null {
        const end = base + size;
        if (!this.idxBuilt) this.rebuildRegionIndex();
        // Layout buckets are not in the lists searched here. Ids grow in registration order,
        // so the smallest one is the first region.
        let first: RegionEntry | null = null;
        const consider = (r: RegionEntry): void => {
            if (r.base >= end || r.base + r.size <= base || r.allowOverlap || r.owner === 'MemoryManager') return;
            if (!first || r.id < first.id) first = r;
        };
        const recent = this.idxRecent;
        for (let i = 0; i < recent.length; i++) consider(recent[i]);

        const sorted = this.idxSorted;
        const maxEnd = this.idxMaxEnd;
        const removed = this.idxRemoved;
        // Last entry that starts before `end`; everything after it starts too late to overlap.
        let lo = 0, hi = sorted.length - 1, last = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (sorted[mid].base < end) { last = mid; lo = mid + 1; } else { hi = mid - 1; }
        }
        for (let i = last; i >= 0 && maxEnd[i] > base; i--) {
            if (removed.size === 0 || !removed.has(sorted[i].id)) consider(sorted[i]);
        }
        return first;
    }

    private overlaps(base1: number, size1: number, base2: number, size2: number): boolean {
        const end1 = base1 + size1;
        const end2 = base2 + size2;
        return base1 < end2 && base2 < end1;
    }

    getMemorySize(): number {
        return this.getMemory().length;
    }

    read(address: number, size: number): Uint8Array | null {
        if (!this.validateRange(address, size, "r")) return null;
        const mem = this.getMemory();
        return mem.subarray(address, address + size);
    }

    write(address: number, data: Uint8Array): number {
        if (!this.validateRange(address, data.length, "w")) return 0;
        const mem = this.getMemory();
        mem.set(data, address);
        markGuestPagesDirty(address, data.length);
        return data.length;
    }

    fill(address: number, size: number, value: number = 0): boolean {
        if (!this.validateRange(address, size, "w")) return false;
        const mem = this.getMemory();
        if (value === 0) zeroGuestRange(mem, address, size);
        else mem.fill(value, address, address + size);
        // Still the owner's to write.
        markGuestPagesDirty(address, size);
        return true;
    }

    private logInvalidAccess(address: number, size: number, perms: string): void {
        Logger.warn(LogCategory.SYSTEM, `Invalid AddressSpace access: addr=0x${address.toString(16)} size=0x${size.toString(16)} requiredPerms=${perms}`);
    }
}
