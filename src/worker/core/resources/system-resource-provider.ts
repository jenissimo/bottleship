/**
 * System Resource Provider - unified management of system resources
 *
 * It provides:
 * - typed resource tables
 * - generation counters against use-after-free
 * - dedicated handling of COM objects
 * - one AddRef/Release mechanism
 */

import { EVENT_TABLE_SLOTS, KERNEL_EVENT_HANDLE_BASE } from "../cpu/hypercall-event-mirror";
import { ResourceTable } from '../resource-table';
import { BaseComObject } from '../com/base-com-object';
import { Logger, LogCategory } from '../logger';
// Import from core directly: routing this through ddraw/constants would re-enter the
// constants module while COM memory is initializing.
import { checkComGuard, comVtableLabel, comVtableOwner, freeComObject } from '../com/com-memory';
import { System } from '../system';
import { namedObjects } from '../../modules/kernel32/named-objects';

export enum ResourceType {
    COM_OBJECT = 'com_object',
    GDI_OBJECT = 'gdi_object',
    KERNEL_OBJECT = 'kernel_object',
    USER_OBJECT = 'user_object',
    FILE_HANDLE = 'file_handle',
}

export const HANDLE_FLAG_INHERIT = 1;
export const HANDLE_FLAG_PROTECT_FROM_CLOSE = 2;
export const IO_COMPLETION_ALL_ACCESS = 0x001f0003;
export const IO_COMPLETION_MODIFY_STATE = 2;
export interface HandleAttributes { readonly grantedAccess: number; readonly flags: number; }

import type { ConsoleDeviceHandle } from "../../modules/kernel32/file-io-console";
import type { FileObject } from "../../winapi/kernel32/file-object";

export interface DirectoryFileHandle {
    readonly kind: "directory-file";
    readonly path: string;
    readonly access: number;
    readonly overlapped: boolean;
    ioSignaled: boolean;
}
export interface ExternalHandleProvider {
    get(handle: number): HandleAttributes | undefined;
    set(handle: number, attributes: HandleAttributes): boolean;
}

export interface ResourceProviderState {
    com: number[][];
    gdi: number[][];
    kernel: number[][];
    user: number[][];
    file: number[][];
    attributes: number[][];
    addressToHandle: number[][];
    handleToAddress: number[][];
    handleToPrimaryAddress: number[][];
    surfacePtrs: number[][];
    counters: number[];
    freeCom: number[];
    freeUser: number[];
    freeFile: number[];
    comGenerations: number[][];
    userGenerations: number[][];
}

export interface ResourceHandle {
    type: ResourceType;
    id: number; // Handle value returned to WinAPI
    generation: number;
}

/**
 * System Resource Provider - the central manager of all system resources
 */
export function describeComObject(obj: unknown): string {
    const o = obj as { iid?: unknown; vtableAddress?: unknown } | null;
    const iid = typeof o?.iid === 'string' && o.iid ? o.iid : 'unknown iid';
    const vtable = typeof o?.vtableAddress === 'number' ? o.vtableAddress >>> 0 : 0;
    return vtable ? `[${comVtableLabel(vtable)} of ${comVtableOwner(vtable)}, iid ${iid}]` : `[iid ${iid}]`;
}

const KERNEL_HANDLE_BASE = KERNEL_EVENT_HANDLE_BASE;
const KERNEL_HANDLE_END = 0x40000;
const KERNEL_HANDLE_SLOTS = (KERNEL_HANDLE_END - KERNEL_HANDLE_BASE) >> 2;
/**
 * Where kernel handles go on while all values of the first range are open: an archive library that
 * keeps two events for every packed file needs more than those.
 */
const MORE_KERNEL_HANDLES_BASE = 0x1000000;
const MORE_KERNEL_HANDLES_END = 0x5000000;
/** NT refuses a process the handle after 2^24. Each one costs host memory, so a leak ends earlier here. */
const KERNEL_HANDLE_LIMIT = 1 << 20;

const isKernelHandleValue = (handle: number): boolean => (handle & 3) === 0
    && (handle >= KERNEL_HANDLE_BASE && handle < KERNEL_HANDLE_END
        || handle >= MORE_KERNEL_HANDLES_BASE && handle < MORE_KERNEL_HANDLES_END);

export class SystemResourceProvider {
    private static instance: SystemResourceProvider;

    // Typed resource tables
    private comObjects: ResourceTable<BaseComObject> = new ResourceTable();
    private gdiObjects: ResourceTable<any> = new ResourceTable();
    private kernelObjects: ResourceTable<any> = new ResourceTable();
    /** Open HANDLE references, keyed by object identity rather than any one alias. */
    private kernelObjectReferences = new WeakMap<object, number>();
    /** Access and inheritance belong to an individual HANDLE, never its shared object. */
    private handleAttributes = new Map<number, HandleAttributes>();
    private externalHandleProviders = new WeakMap<object, ExternalHandleProvider>();
    private userObjects: ResourceTable<any> = new ResourceTable();
    private fileHandles: ResourceTable<any> = new ResourceTable();

    // Mapping from emulator memory address to handle
    private addressToHandle: Map<number, number> = new Map();
    private handleToAddress: Map<number, number> = new Map();
    // The FIRST address a handle was mapped at — the object's own identity. handleToAddress
    // holds the LAST one, and QueryInterface tear-offs remap the same handle onto a fresh
    // guest block, so anything that means "this object's own interface pointer" (per-interface
    // refcounting) must read this instead.
    private handleToPrimaryAddress: Map<number, number> = new Map();

    // OPTIMIZATION: Index for fast lookup of surfaces by surfacePtr
    // Maps surfacePtr -> Set of COM object handles that share this surfacePtr
    // This avoids O(N) iteration over all COM objects in ReleaseDC and other hot paths
    private surfacePtrIndex: Map<number, Set<number>> = new Map();
    // Reverse mapping for O(1) cleanup: handle -> surfacePtr
    private handleToSurfacePtr: Map<number, number> = new Map();

    // Handle allocation — typed ranges to catch cross-type handle misuse in debug mode.
    // COM is generation-tagged (see comSlotGeneration below): the slot lives in the COM
    // range but the returned handle also carries a generation in bits >=19, so tagged COM
    // handles span {gen0: 0x01000-0x2FFFF} ∪ {gen>=1: 0x80000-0x3BFFFF} and are resolved by
    // map membership, not range. The other classes remain plain monotonic ranges.
    // | Type   | Range            | Mask       |
    // |--------|------------------|------------|
    // | COM    | 0x01000-0x2FFFF  | 0x0-2xxxx  | (slot; +generation in bits >=19)
    // | KERNEL | 0x30000-0x3FFFF  | 0x3xxxx    | then 0x1000000-0x4FFFFFF
    // | USER   | 0x40000-0x4FFFF  | 0x4xxxx    |
    // | FILE   | 0x50000-0x5FFFF  | 0x5xxxx    |
    // | GDI    | 0x60000-0x6FFFF  | 0x6xxxx    |
    private nextComHandle    = 0x01000;
    private nextGdiHandle    = 0x60000;
    private nextKernelHandle = 0x30000;
    private nextUserHandle   = 0x40000;
    private nextFileHandle   = 0x50000;
    private moreKernelHandle = MORE_KERNEL_HANDLES_BASE;
    private kernelHandleLimit = KERNEL_HANDLE_LIMIT;
    /** One bit for each value of the first kernel range that is open. */
    private readonly kernelSlotsInUse = new Uint32Array(KERNEL_HANDLE_SLOTS >> 5);

    // Free lists for handle recycling.
    // Holds RAW slot values (not the generation-tagged handle). FIFO (push/shift) so reuse
    // is spread across all freed slots → a single slot's generation wraps slowly.
    private freeComHandles: number[] = [];
    /** Freed USER handle SLOTS (generation stripped), reused FIFO (see registerUserObject). */
    private freeUserHandles: number[] = [];
    /** Closed FILE handle slots, reused FIFO like the Win32 process handle table. */
    private freeFileHandles: number[] = [];

    // Generation tagging for COM handles. COM is the only recycled handle class, and a guest
    // that caches a D3DTEXTUREHANDLE across a destroy+recreate (UE1 level load) would otherwise
    // have its stale handle silently resolve to whatever NEW object took the recycled slot —
    // the "cursor texture on a UI element" / TR2 boot-texture-fragment bug class. We bump a
    // per-slot generation on every reuse and fold it into the handle value, so the recycled
    // handle differs from the stale one and the stale handle resolves to null (no object).
    //   tagged = slot | (gen << COM_GEN_SHIFT)
    // Constraints baked into the bit layout:
    //   - gen>=1 lands at >= 0x80000, DISJOINT from kernel/user/file/gdi (0x30000-0x6FFFF);
    //     gen==0 stays in the legacy COM range 0x01000-0x2FFFF (identical to old behavior).
    //   - tagged stays < 0x400000, BELOW the HEAP where COM-object structs live, so a tagged
    //     handle can never collide with a real COM-object ADDRESS in the address-or-handle
    //     dual resolution (resolve()/getComObjectByAddress try address lookup first).
    // 3 bits (8 generations) is what the cramped <0x400000 safe zone allows; combined with
    // FIFO recycling that is ample to defeat practical immediate-reuse aliasing.
    private static readonly COM_GEN_SHIFT = 19;
    private static readonly COM_GEN_MASK  = 0x7;
    /** Raw COM handle slot (generation stripped). Used by ddraw texture-registry slot recycle. */
    static readonly COM_SLOT_MASK = 0x7FFFF;
    private comSlotGeneration: Map<number, number> = new Map(); // raw slot -> current generation

    // Generation tagging for USER handles — same hazard, same answer as COM: the slot comes
    // back on DeleteObject/DestroyIcon/DestroyWindow, and a guest holding the stale HBITMAP
    // would otherwise operate on whatever unrelated object took the slot. The generation
    // lives in bits 0..1 (slots step by 4, so those bits are free), which keeps the tagged
    // handle inside 0x40000-0x4FFFF and therefore inside getResource's USER range.
    private static readonly USER_GEN_MASK = 0x3;
    private userSlotGeneration: Map<number, number> = new Map(); // raw slot -> current generation

    static getInstance(): SystemResourceProvider {
        if (!SystemResourceProvider.instance) {
            SystemResourceProvider.instance = new SystemResourceProvider();
        }
        return SystemResourceProvider.instance;
    }

    /**
     * Register a COM object and return its handle
     */
    registerComObject(obj: BaseComObject): number {
        let slot: number;
        if (this.freeComHandles.length > 0) {
            slot = this.freeComHandles.shift()!; // FIFO — see freeComHandles comment
        } else {
            slot = this.nextComHandle;
            if (slot >= 0x30000) {
                Logger.error(LogCategory.RESOURCE, `COM handle slot range exhausted! slot=0x${slot.toString(16)}`);
            }
            this.nextComHandle += 4;
        }

        // Bump the slot's generation on every (re)allocation so a recycled slot yields a
        // different tagged handle than any stale handle the guest may still hold.
        const gen = (((this.comSlotGeneration.get(slot) ?? -1) + 1) & SystemResourceProvider.COM_GEN_MASK) >>> 0;
        this.comSlotGeneration.set(slot, gen);
        const handle = ((slot | (gen << SystemResourceProvider.COM_GEN_SHIFT)) >>> 0);

        this.comObjects.create(handle, obj);

        Logger.verbose(LogCategory.RESOURCE, `Registered COM object ${obj.constructor.name} handle=0x${handle.toString(16)} (slot=0x${slot.toString(16)} gen=${gen})`);
        return handle;
    }

    /**
     * Map a memory address to a COM handle
     */
    mapAddressToHandle(address: number, handle: number): void {
        Logger.log(LogCategory.RESOURCE, `mapAddressToHandle: 0x${address.toString(16)} -> handle=0x${handle.toString(16)}`);
        this.addressToHandle.set(address, handle);
        this.handleToAddress.set(handle, address);
        if (!this.handleToPrimaryAddress.has(handle)) this.handleToPrimaryAddress.set(handle, address);
    }

    /**
     * Get a COM object by its memory address
     */
    getComObjectByAddress(address: number): BaseComObject | null {
        const handle = this.addressToHandle.get(address);
        if (handle === undefined) return null;

        // Check guard bytes if memory is available
        const system = System.getInstance();
        const mem8 = system.process?.getCurrentMemory();
        if (mem8 && !checkComGuard(mem8, address)) {
            Logger.error(LogCategory.RESOURCE, `COM object at 0x${address.toString(16)} has corrupted guard bytes! Memory corruption detected.`);
            // Don't return null yet, let it continue but log the error
        }

        return this.getComObject(handle);
    }

    /**
     * FAST PATH: Get a COM object by address without guard byte checks.
     * Use only in hot-path fast implementations where corruption detection is non-critical.
     */
    getComObjectByAddressFast(address: number): BaseComObject | null {
        const handle = this.addressToHandle.get(address);
        if (handle === undefined) return null;
        return this.comObjects.getByHandle(handle);
    }

    /**
     * Get a COM object address by handle
     */
    getAddressForHandle(handle: number): number | null {
        return this.handleToAddress.get(handle) ?? null;
    }

    /**
     * The address the object was FIRST published at — its own interface pointer, stable for
     * the object's whole life. Use this (not getAddressForHandle) wherever "the pointer this
     * object was created as" is meant: a tear-off remaps the handle and would otherwise
     * silently become the answer.
     */
    getPrimaryAddressForHandle(handle: number): number | null {
        return this.handleToPrimaryAddress.get(handle) ?? null;
    }

    /**
     * Get a COM object by handle
     */
    getComObject(handle: number): BaseComObject | null {
        return this.comObjects.getByHandle(handle);
    }

    /**
     * Get all active COM objects
     */
    getAllComObjects(): BaseComObject[] {
        return this.comObjects.getAllItems();
    }

    /**
     * OPTIMIZATION: Register a surface's surfacePtr for fast lookup
     * Called when a DirectDrawSurface is created or its surfacePtr is set
     */
    registerSurfacePtr(handle: number, surfacePtr: number): void {
        if (surfacePtr <= 0) return;

        let handles = this.surfacePtrIndex.get(surfacePtr);
        if (!handles) {
            handles = new Set();
            this.surfacePtrIndex.set(surfacePtr, handles);
        }
        handles.add(handle);

        // Store reverse mapping for O(1) cleanup in unregisterComObject
        this.handleToSurfacePtr.set(handle, surfacePtr);
    }

    /**
     * OPTIMIZATION: Unregister a surface's surfacePtr
     * Called when a DirectDrawSurface is destroyed
     */
    unregisterSurfacePtr(handle: number, surfacePtr: number): void {
        if (surfacePtr <= 0) return;

        const handles = this.surfacePtrIndex.get(surfacePtr);
        if (handles) {
            handles.delete(handle);
            if (handles.size === 0) {
                this.surfacePtrIndex.delete(surfacePtr);
            }
        }
    }

    /**
     * OPTIMIZATION: Get all COM objects that share the given surfacePtr
     * Returns empty array if no objects found (O(1) lookup instead of O(N))
     */
    getComObjectsBySurfacePtr(surfacePtr: number): BaseComObject[] {
        if (surfacePtr <= 0) return [];

        const handles = this.surfacePtrIndex.get(surfacePtr);
        if (!handles || handles.size === 0) return [];

        const result: BaseComObject[] = [];
        for (const handle of handles) {
            const obj = this.comObjects.getByHandle(handle);
            if (obj) result.push(obj);
        }
        return result;
    }

    /**
     * Unregister a COM object (called when refcount reaches 0)
     */
    unregisterComObject(handle: number): BaseComObject | null {
        const obj = this.comObjects.release(handle);
        if (obj) {
            // Drop ALL address mappings for this handle (QueryInterface tear-offs and
            // sub-objects map extra guest blocks to the same handle) and return each
            // backing block to the system-object pool — real COM frees the object
            // memory on final Release.
            const memory = System.getInstance().process?.memory;
            for (const [addr, h] of this.addressToHandle.entries()) {
                if (h === handle) {
                    this.addressToHandle.delete(addr);
                    if (memory) freeComObject(memory, addr);
                }
            }
            this.handleToAddress.delete(handle);
            this.handleToPrimaryAddress.delete(handle);

            // OPTIMIZATION: Cleanup surfacePtr index (O(1) using reverse mapping)
            const surfacePtr = this.handleToSurfacePtr.get(handle);
            if (surfacePtr !== undefined) {
                this.unregisterSurfacePtr(handle, surfacePtr);
                this.handleToSurfacePtr.delete(handle);
            }

            // Recycle the RAW slot for reuse (FIFO). The generation is bumped on the next
            // reuse in registerComObject, so the recycled handle differs from this one.
            const slot = (handle & SystemResourceProvider.COM_SLOT_MASK) >>> 0;
            this.freeComHandles.push(slot);

            Logger.verbose(LogCategory.RESOURCE, `Unregistered COM object ${obj.constructor.name} handle=0x${handle.toString(16)} (slot=0x${slot.toString(16)})`);
        }
        return obj;
    }

    /**
     * Register a GDI object
     */
    registerGdiObject(obj: any): number {
        const handle = this.nextGdiHandle;
        if (handle >= 0x70000) {
            Logger.error(LogCategory.RESOURCE, `GDI handle range exhausted! handle=0x${handle.toString(16)}`);
        }
        this.gdiObjects.create(handle, obj);
        this.nextGdiHandle += 4;

        Logger.verbose(LogCategory.RESOURCE, `Registered GDI object handle=0x${handle.toString(16)}`);
        return handle;
    }

    /**
     * Get a GDI object by handle
     */
    getGdiObject(handle: number): any {
        return this.gdiObjects.getByHandle(handle);
    }

    /**
     * Unregister a GDI object
     */
    unregisterGdiObject(handle: number): any {
        return this.gdiObjects.release(handle);
    }

    /**
     * Register a kernel object (file handles, etc.)
     */
    registerKernelObject(obj: any, attributes?: HandleAttributes): number {
        // A fresh object gets the next value nobody holds (values a process inherited at
        // creation are already taken, see registerKernelObjectAt). Values of closed handles
        // come back round, as on NT: a title that opens and closes one per frame or per file
        // walks past the end of the first range in minutes.
        if (this.kernelObjects.size >= this.kernelHandleLimit) {
            Logger.error(LogCategory.RESOURCE, `Kernel handle table full: `
                + Object.entries(this.kernelHandleKinds()).map(([kind, count]) => `${kind} ${count}`).join(", "));
            return 0;
        }
        const cursor = (this.nextKernelHandle - KERNEL_HANDLE_BASE) >>> 2;
        // Guest code and the second processor know an event or a mutex only from the event table,
        // so one with a value outside of it is slower.
        const inTable = obj?.kind === 'event' || obj?.kind === 'mutex' ? this.freeKernelSlot(cursor % EVENT_TABLE_SLOTS, EVENT_TABLE_SLOTS) : -1;
        const slot = inTable >= 0 ? inTable : this.freeKernelSlot(cursor, KERNEL_HANDLE_SLOTS);
        const handle = slot >= 0 ? KERNEL_HANDLE_BASE + slot * 4 : this.nextFreeMoreKernelHandle();
        this.addKernelObject(handle, obj, attributes ?? {
            grantedAccess: obj?.kind === 'iocp' ? IO_COMPLETION_ALL_ACCESS : 0x001fffff, flags: 0,
        });
        if (slot >= 0) {
            const next = (inTable >= 0 ? Math.max(cursor, slot) : slot) + 1;
            this.nextKernelHandle = KERNEL_HANDLE_BASE + next % KERNEL_HANDLE_SLOTS * 4;
        }

        Logger.verbose(LogCategory.RESOURCE, `Registered kernel object handle=0x${handle.toString(16)}`);
        return handle;
    }

    /** The first free one of the first `slots` values, from `from` on and then round; -1: all are open. */
    private freeKernelSlot(from: number, slots: number): number {
        const words = slots >>> 5, first = from >>> 5;
        for (let n = 0; n <= words; n++) {
            const word = (first + n) % words;
            const free = ~this.kernelSlotsInUse[word]! & (n === 0 ? -1 << (from & 31) : -1);
            if (free !== 0) return word * 32 + 31 - Math.clz32(free & -free);
        }
        return -1;
    }

    private nextFreeMoreKernelHandle(): number {
        let handle = this.moreKernelHandle;
        const step = () => { handle = handle + 4 < MORE_KERNEL_HANDLES_END ? handle + 4 : MORE_KERNEL_HANDLES_BASE; };
        while (this.kernelObjects.isValid(handle)) step();
        const found = handle;
        step();
        this.moreKernelHandle = handle;
        return found;
    }

    private addKernelObject(handle: number, obj: any, attributes: HandleAttributes): void {
        this.kernelObjects.create(handle, obj);
        this.markKernelSlot(handle, true);
        this.handleAttributes.set(handle, attributes);
        if (obj !== null && (typeof obj === 'object' || typeof obj === 'function')) {
            this.kernelObjectReferences.set(obj, (this.kernelObjectReferences.get(obj) ?? 0) + 1);
        }
    }

    private markKernelSlot(handle: number, open: boolean): void {
        if (handle < KERNEL_HANDLE_BASE || handle >= KERNEL_HANDLE_END) return;
        const slot = (handle - KERNEL_HANDLE_BASE) >>> 2, bit = 1 << (slot & 31);
        if (open) this.kernelSlotsInUse[slot >>> 5]! |= bit;
        else this.kernelSlotsInUse[slot >>> 5]! &= ~bit;
    }

    /**
     * Register a kernel object at a handle value chosen by the caller.
     *
     * Inheritance is the one producer: an inherited handle has the SAME value in the child
     * as in the parent (the value travels on the command line or in the environment), so the
     * child's table must hold it there rather than at the next free slot. Refuses a value
     * outside the kernel range or one already in use.
     */
    registerKernelObjectAt(handle: number, obj: any, attributes?: HandleAttributes): boolean {
        handle >>>= 0;
        if (!isKernelHandleValue(handle) || this.kernelObjects.isValid(handle)) return false;
        this.addKernelObject(handle, obj, attributes ?? { grantedAccess: 0x001fffff, flags: 0 });
        return true;
    }

    /** Every kernel handle this process holds with HANDLE_FLAG_INHERIT set, lowest first. */
    inheritableKernelHandles(): number[] {
        const out: number[] = [];
        for (const [handle, attributes] of this.handleAttributes) {
            if ((attributes.flags & HANDLE_FLAG_INHERIT) && this.kernelObjects.getByHandle(handle) !== null) out.push(handle);
        }
        return out.sort((a, b) => a - b);
    }

    /**
     * Get a kernel object by handle
     */
    getKernelObject(handle: number): any {
        return this.kernelObjects.getByHandle(handle);
    }

    /** Open kernel handles by the kind of their object, the most frequent first. */
    kernelHandleKinds(): Record<string, number> {
        const counts = new Map<string, number>();
        for (const obj of this.kernelObjects.getAllItems()) {
            const kind = String(obj?.kind ?? obj?.constructor?.name ?? typeof obj);
            counts.set(kind, (counts.get(kind) ?? 0) + 1);
        }
        return Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]));
    }

    /** Told about an object that has no handle in this process any more. */
    onLastHandleClosed: ((object: object) => void) | null = null;

    /**
     * Unregister a kernel object
     */
    unregisterKernelObject(handle: number): any {
        const obj = this.kernelObjects.release(handle);
        if (obj !== null) this.markKernelSlot(handle >>> 0, false);
        // Not only CloseHandle takes a value away: an object that got it next could not be closed.
        namedObjects.forget(handle);
        if (obj !== null) this.handleAttributes.delete(handle >>> 0);
        if (obj !== null && (typeof obj === 'object' || typeof obj === 'function')) {
            const remaining = (this.kernelObjectReferences.get(obj) ?? 1) - 1;
            if (remaining > 0) this.kernelObjectReferences.set(obj, remaining);
            else {
                this.kernelObjectReferences.delete(obj);
                this.onLastHandleClosed?.(obj);
            }
        }
        return obj;
    }

    setExternalHandleProvider(owner: object, provider: ExternalHandleProvider): void {
        this.externalHandleProviders.set(owner, provider);
    }

    getHandleAttributes(handle: number): HandleAttributes | undefined {
        const own = this.handleAttributes.get(handle >>> 0);
        if (own) return own;
        const owner = System.getInstance().process;
        return owner ? this.externalHandleProviders.get(owner)?.get(handle >>> 0) : undefined;
    }

    setHandleAttributes(handle: number, attributes: HandleAttributes): boolean {
        handle >>>= 0;
        if (!this.handleAttributes.has(handle)) {
            const owner = System.getInstance().process;
            return !!owner && !!this.externalHandleProviders.get(owner)?.set(handle, attributes);
        }
        this.handleAttributes.set(handle, { grantedAccess: attributes.grantedAccess >>> 0, flags: attributes.flags & 3 });
        return true;
    }

    setHandleFlags(handle: number, mask: number, flags: number): boolean {
        const current = this.getHandleAttributes(handle);
        return !!current && this.setHandleAttributes(handle, {
            grantedAccess: current.grantedAccess, flags: (current.flags & ~(mask & 3)) | (flags & mask & 3),
        });
    }

    hasHandleAccess(handle: number, required: number): boolean {
        const attributes = this.getHandleAttributes(handle);
        return !!attributes && (attributes.grantedAccess & required) === required;
    }

    kernelObjectReferenceCount(obj: object): number {
        return this.kernelObjectReferences.get(obj) ?? 0;
    }

    hasKernelObjectReference(obj: object): boolean {
        return this.kernelObjectReferences.has(obj);
    }

    /**
     * Register a user object (windows, bitmaps, icons, cursors).
     *
     * Handles are RECYCLED. The user range holds 16384 handles; a launcher that rebuilds its
     * buttons from a compatible bitmap per repaint burns six of them a frame, so a monotonic
     * allocator runs off the end of the range within a couple of minutes — and the handles it
     * then hands out fall inside the FILE and GDI ranges, where getResource() dispatches them
     * to the wrong table. Windows survives that workload because its handle slots come back on
     * DeleteObject/DestroyIcon, not because its space is unbounded.
     *
     * Recycling ALIASES, so the slot is generation-tagged (see USER_GEN_MASK): a stale
     * HBITMAP resolves to null instead of silently naming whatever icon/cursor/window took
     * the slot next.
     */
    registerUserObject(obj: any): number {
        let slot: number;
        if (this.freeUserHandles.length > 0) {
            slot = this.freeUserHandles.shift()!; // FIFO — delay reuse of any one slot
        } else {
            slot = this.nextUserHandle;
            if (slot >= 0x50000) {
                Logger.error(LogCategory.RESOURCE, `User handle range exhausted! handle=0x${slot.toString(16)}`);
            }
            this.nextUserHandle += 4;
        }
        const gen = (((this.userSlotGeneration.get(slot) ?? -1) + 1) & SystemResourceProvider.USER_GEN_MASK) >>> 0;
        this.userSlotGeneration.set(slot, gen);
        const handle = (slot | gen) >>> 0;
        this.userObjects.create(handle, obj);

        Logger.log(LogCategory.RESOURCE, `Registered user object handle=0x${handle.toString(16)} type=${obj?.type || '?'}`);
        return handle;
    }

    /**
     * Get a user object by handle
     */
    getUserObject(handle: number): any {
        return this.userObjects.getByHandle(handle);
    }

    /**
     * Unregister a user object and return its slot to the free list.
     */
    unregisterUserObject(handle: number): any {
        const obj = this.userObjects.release(handle);
        if (obj !== null && obj !== undefined) {
            // Recycle the RAW slot; the generation is bumped on the next reuse, so the
            // recycled handle differs from this one.
            this.freeUserHandles.push((handle & ~SystemResourceProvider.USER_GEN_MASK) >>> 0);
        }
        return obj;
    }

    /**
     * Register a file handle
     */
    registerFileHandle(obj: FileObject | DirectoryFileHandle | ConsoleDeviceHandle): number {
        let handle: number;
        if (this.freeFileHandles.length > 0) {
            handle = this.freeFileHandles.shift()!;
        } else {
            handle = this.nextFileHandle;
            if (handle >= 0x60000) {
                Logger.error(LogCategory.RESOURCE, `File handle range exhausted! handle=0x${handle.toString(16)}`);
            }
            this.nextFileHandle += 4;
        }
        this.fileHandles.create(handle, obj);
        this.kernelObjectReferences.set(obj, this.kernelObjectReferenceCount(obj) + 1);
        this.handleAttributes.set(handle, { grantedAccess: 0x001f01ff, flags: 0 });

        Logger.verbose(LogCategory.RESOURCE, `Registered file handle=0x${handle.toString(16)}`);
        return handle;
    }

    /**
     * Get a file handle object
     */
    getFileHandle(handle: number): FileObject | ConsoleDeviceHandle | null {
        const file = this.fileHandles.getByHandle(handle);
        return file?.kind === "directory-file" ? null : file;
    }

    getDirectoryHandle(handle: number): DirectoryFileHandle | null {
        const file = this.fileHandles.getByHandle(handle);
        return file?.kind === "directory-file" ? file : null;
    }

    /**
     * Unregister a file handle
     */
    unregisterFileHandle(handle: number): FileObject | DirectoryFileHandle | ConsoleDeviceHandle | null {
        const obj = this.fileHandles.release(handle);
        if (obj !== null) this.handleAttributes.delete(handle >>> 0);
        if (obj !== null && obj !== undefined) {
            this.freeFileHandles.push(handle >>> 0);
            const remaining = this.kernelObjectReferenceCount(obj) - 1;
            if (remaining > 0) this.kernelObjectReferences.set(obj, remaining);
            else this.kernelObjectReferences.delete(obj);
        }
        return obj;
    }

    /**
     * Generic resource lookup by handle — uses typed ranges for O(1) dispatch
     */
    getResource(handle: number): { type: ResourceType; resource: any } | null {
        // COM handles are generation-tagged and may exceed the legacy 0x01000-0x2FFFF range
        // (gen>=1 lands at >=0x80000), so resolve them by map membership rather than by range.
        // Their value space is disjoint from the other classes' ranges (0x30000-0x6FFFF), so
        // this cannot shadow a kernel/user/file/gdi handle.
        const comResource = this.comObjects.getByHandle(handle);
        if (comResource) return { type: ResourceType.COM_OBJECT, resource: comResource };

        let resource: any;
        if (handle >= 0x60000 && handle < 0x70000) {
            resource = this.gdiObjects.getByHandle(handle);
            if (resource) return { type: ResourceType.GDI_OBJECT, resource };
        } else if (isKernelHandleValue(handle)) {
            resource = this.kernelObjects.getByHandle(handle);
            if (resource) return { type: ResourceType.KERNEL_OBJECT, resource };
        } else if (handle >= 0x40000 && handle < 0x50000) {
            resource = this.userObjects.getByHandle(handle);
            if (resource) return { type: ResourceType.USER_OBJECT, resource };
        } else if (handle >= 0x50000 && handle < 0x60000) {
            resource = this.fileHandles.getByHandle(handle);
            if (resource) return { type: ResourceType.FILE_HANDLE, resource };
        }
        return null;
    }

    /**
     * Check if a handle is valid
     */
    isValidHandle(handle: number): boolean {
        return this.getResource(handle) !== null;
    }

    /**
     * Get resource statistics
     */
    getStatistics(): Record<ResourceType, { count: number; peak: number }> {
        return {
            [ResourceType.COM_OBJECT]: {
                count: this.comObjects.getStatistics().count,
                peak: this.comObjects.getStatistics().peak
            },
            [ResourceType.GDI_OBJECT]: {
                count: this.gdiObjects.getStatistics().count,
                peak: this.gdiObjects.getStatistics().peak
            },
            [ResourceType.KERNEL_OBJECT]: {
                count: this.kernelObjects.getStatistics().count,
                peak: this.kernelObjects.getStatistics().peak
            },
            [ResourceType.USER_OBJECT]: {
                count: this.userObjects.getStatistics().count,
                peak: this.userObjects.getStatistics().peak
            },
            [ResourceType.FILE_HANDLE]: {
                count: this.fileHandles.getStatistics().count,
                peak: this.fileHandles.getStatistics().peak
            }
        };
    }

    /**
     * Scan for COM objects with suspiciously high refcounts (leak detection).
     * Call periodically (e.g., every few seconds) during gameplay.
     */
    scanForLeaks(threshold: number = 100): void {
        const allCom = this.comObjects.getAllItems();
        for (const obj of allCom) {
            if (obj && typeof obj === 'object' && 'refCount' in obj) {
                const comObj = obj as BaseComObject;
                if (comObj.refCount > threshold) {
                    Logger.warn(LogCategory.RESOURCE,
                        `COM LEAK? ${comObj.constructor.name} handle=0x${comObj.handle.toString(16)} ` +
                        `refCount=${comObj.refCount} (threshold=${threshold})`);
                }
            }
        }
    }

    /**
     * Force-release all COM objects regardless of refcount.
     * Called during shutdown to prevent VRAM and memory leaks.
     */
    forceReleaseAllCom(): void {
        const allCom = this.comObjects.getAllItems();
        let released = 0;
        for (const obj of allCom) {
            if (obj && typeof obj === 'object' && 'forceRelease' in obj) {
                try {
                    (obj as BaseComObject).forceRelease();
                    released++;
                } catch (e) {
                    Logger.warn(LogCategory.RESOURCE, `Error force-releasing COM object: ${e}`);
                }
            }
        }
        if (released > 0) {
            Logger.log(LogCategory.RESOURCE, `Force-released ${released} COM objects during shutdown`);
        }
    }

    captureState(ref: (obj: unknown, where: string) => number): ResourceProviderState {
        const table = <T>(name: string, t: ResourceTable<T>) =>
            t.entries().map(([handle, obj]) => [handle, ref(obj, `${name} 0x${handle.toString(16)}`)]);
        const comTable = this.comObjects.entries().map(([handle, obj]) => [handle, ref(obj, `com 0x${handle.toString(16)} ${describeComObject(obj)}`)]);
        return {
            com: comTable,
            gdi: table('gdi', this.gdiObjects),
            kernel: table('kernel', this.kernelObjects),
            user: table('user', this.userObjects),
            file: table('file', this.fileHandles),
            attributes: [...this.handleAttributes].map(([h, a]) => [h, a.grantedAccess, a.flags]),
            addressToHandle: [...this.addressToHandle],
            handleToAddress: [...this.handleToAddress],
            handleToPrimaryAddress: [...this.handleToPrimaryAddress],
            surfacePtrs: [...this.handleToSurfacePtr],
            counters: [this.nextComHandle, this.nextGdiHandle, this.nextKernelHandle, this.nextUserHandle, this.nextFileHandle, this.moreKernelHandle],
            freeCom: [...this.freeComHandles],
            freeUser: [...this.freeUserHandles],
            freeFile: [...this.freeFileHandles],
            comGenerations: [...this.comSlotGeneration],
            userGenerations: [...this.userSlotGeneration],
        };
    }

    restoreState(state: ResourceProviderState, object: (ref: number) => unknown): void {
        const fill = <T>(t: ResourceTable<T>, rows: number[][]) => {
            t.clear();
            for (const [handle, ref] of rows) t.create(handle, object(ref) as T);
        };
        fill(this.comObjects, state.com);
        fill(this.gdiObjects, state.gdi);
        fill(this.kernelObjects, state.kernel);
        this.kernelSlotsInUse.fill(0);
        for (const [handle] of state.kernel) this.markKernelSlot(handle, true);
        fill(this.userObjects, state.user);
        fill(this.fileHandles, state.file);
        this.kernelObjectReferences = new WeakMap();
        for (const [, ref] of [...state.kernel, ...state.file]) {
            const obj = object(ref);
            if (obj !== null && typeof obj === 'object') this.kernelObjectReferences.set(obj, (this.kernelObjectReferences.get(obj) ?? 0) + 1);
        }
        this.handleAttributes = new Map(state.attributes.map(([h, grantedAccess, flags]) => [h, { grantedAccess, flags }]));
        this.addressToHandle = new Map(state.addressToHandle.map(([a, h]) => [a, h]));
        this.handleToAddress = new Map(state.handleToAddress.map(([h, a]) => [h, a]));
        this.handleToPrimaryAddress = new Map(state.handleToPrimaryAddress.map(([h, a]) => [h, a]));
        this.surfacePtrIndex.clear();
        this.handleToSurfacePtr.clear();
        for (const [handle, ptr] of state.surfacePtrs) this.registerSurfacePtr(handle, ptr);
        [this.nextComHandle, this.nextGdiHandle, this.nextKernelHandle, this.nextUserHandle, this.nextFileHandle,
            this.moreKernelHandle = MORE_KERNEL_HANDLES_BASE] = state.counters;
        this.freeComHandles = [...state.freeCom];
        this.freeUserHandles = [...state.freeUser];
        this.freeFileHandles = [...state.freeFile];
        this.comSlotGeneration = new Map(state.comGenerations.map(([k, v]) => [k, v]));
        this.userSlotGeneration = new Map(state.userGenerations.map(([k, v]) => [k, v]));
    }

    /**
     * Cleanup all resources (for shutdown)
     */
    cleanup(): void {
        Logger.log(LogCategory.RESOURCE, 'Cleaning up all resources');

        // Force-release COM objects first (triggers destroy() for GPU resource cleanup)
        this.forceReleaseAllCom();

        // Note: ResourceTable cleanup is handled by the tables themselves
        this.comObjects = new ResourceTable();
        this.gdiObjects = new ResourceTable();
        this.kernelObjects = new ResourceTable();
        this.kernelObjectReferences = new WeakMap();
        this.handleAttributes.clear();
        this.externalHandleProviders = new WeakMap();
        this.userObjects = new ResourceTable();
        this.fileHandles = new ResourceTable();

        // Clear address mappings
        this.addressToHandle.clear();
        this.handleToAddress.clear();
        this.handleToPrimaryAddress.clear();

        // Clear surfacePtr index
        this.surfacePtrIndex.clear();
        this.handleToSurfacePtr.clear();

        // Reset typed handle counters and free lists
        this.nextComHandle    = 0x01000;
        this.nextGdiHandle    = 0x60000;
        this.nextKernelHandle = 0x30000;
        this.nextUserHandle   = 0x40000;
        this.nextFileHandle   = 0x50000;
        this.moreKernelHandle = MORE_KERNEL_HANDLES_BASE;
        this.kernelSlotsInUse.fill(0);
        namedObjects.reset();
        this.freeComHandles   = [];
        this.freeUserHandles  = [];
        this.freeFileHandles  = [];
        this.comSlotGeneration.clear();
        this.userSlotGeneration.clear();
    }
}

/**
 * Helper extensions for ResourceTable statistics
 */
declare module '../resource-table' {
    interface ResourceTable<T> {
        getStatistics(): { count: number; peak: number };
    }
}

// Add statistics method to ResourceTable.
// `count` is the true live-object count. `peak` is a high-water mark across OBSERVATIONS
// (it can only rise when someone calls this) — it is not a continuously tracked maximum, so
// never read it as "the most handles this table ever held".
(ResourceTable.prototype as any).getStatistics = function () {
    const count = this.getAllItems().length;
    this.__peakObserved = Math.max(this.__peakObserved ?? 0, count);
    return { count, peak: this.__peakObserved };
};
