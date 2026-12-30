import { System } from '../core/system';
import { loadedHleModules } from '../core/hle-module-images';
import { resolveThunkedDllAlias } from '../core/dll-aliases';
import { TimeService, type ClockState } from '../runtime/time';
import type { AddressSpace, RegionEntry } from '../core/memory/address-space';
import type { TimerWheel } from '../core/scheduler/timer-wheel';
import type { ThunkDispatcher } from '../core/thunking/thunk-dispatcher';
import type { CallbackManager } from '../core/thunking/callback-manager';
import { hypercallDataManager, type HypercallState } from '../core/cpu/hypercall-data';
import { cpuViews } from '../core/cpu/cpu-views';
import { ThreadState, WaitReason, type KernelEventObject, type KernelMutexObject, type KernelSemaphoreObject, type KernelThreadObject } from '../core/scheduler/types';
import { THREAD_FIELDS, type SchedulerState } from '../core/scheduler/scheduler';
import type { ResourceProviderState } from '../core/resources/system-resource-provider';
import type { MemoryManagerState } from '../core/process';
import type { ThunkGeneratorState, ThunkStub } from '../core/thunking/thunk-generator';
import { captureKernel32Memory, restoreKernel32Memory, sections32, type Kernel32MemoryState } from '../modules/kernel32/memory';
import { isPrivate, protectionOf, type SectionState } from '../winapi/kernel32/sections';
import { pickSaved, savestateParticipants, schemaHash, stateKeys, type CaptureContext, type FieldPolicy } from './participant';
import { WwtEmulator } from '../wwt/emulator';
import { CPU_FIELDS, captureCpu, restoreCpu, type V86Cpu } from './participants/cpu';
import { MODULE_IMAGES_SCHEMA, moduleImagesHooks, type ModuleImagesState } from './participants/module-images';
import { CaptureRefusal, objectCodecs } from './object-codecs';
import { registerKernel32Participant } from '../modules/kernel32/savestate';
import { registerUser32Participants } from '../modules/user32/savestate';
import { registerGdi32Participants } from '../modules/gdi32/savestate';
import type { SaveValue } from './value-codec';
import { STATELESS_MODULES } from './stateless-modules';

function v86Cpu(): V86Cpu {
    const v86 = System.getInstance().process?.v86 as { cpu?: V86Cpu; v86?: { cpu?: V86Cpu } } | undefined;
    const cpu = v86?.cpu ?? v86?.v86?.cpu;
    if (!cpu) throw new Error('savestate: no CPU');
    return cpu;
}

function process() {
    const p = System.getInstance().process;
    if (!p) throw new Error('savestate: no process');
    return p;
}

const as = <T>(v: SaveValue) => v as unknown as T;
const save = (v: unknown) => v as SaveValue;

function rewindRestartableParks(state: SchedulerState, ctx: CaptureContext): void {
    const p = process();
    const sched = System.getInstance().scheduler;
    const spinPatched = new Set<number>();
    for (const park of p.dispatcher.restartableParks()) {
        const stub = p.thunkGenerator.getStubById(park.functionId);
        const thread = state.threads.find(t => t.id === park.threadId);
        const what = `thread ${park.threadId} in ${park.functionName}`;
        if (!stub || !thread?.context) throw new CaptureRefusal(`savestate: cannot rewind ${what}`);
        if (thread.state !== ThreadState.WAITING || thread.waitInfo?.reason !== WaitReason.ASYNC_THUNK
            || park.generation === 0 || sched.getAsyncParkGeneration(thread.id) !== park.generation) {
            throw new CaptureRefusal(`savestate: ${what} is not parked`);
        }
        const argBytes = park.argBytes;
        if (park.args.length < argBytes) throw new CaptureRefusal(`savestate: the arguments of ${what} were not kept`);
        const regs = { eip: stub.address, esp: park.esp };
        thread.context = { ...thread.context, ...regs };
        thread.waitInfo = null;
        if (thread.id === state.currentThreadId) {
            const owner = sched.lazyFpuOwnerThreadId();
            if (owner !== null && owner !== thread.id) throw new CaptureRefusal(`savestate: the live FPU of ${what} belongs to thread ${owner}`);
            thread.state = ThreadState.RUNNING;
            const c = thread.context;
            ctx.overrideCpu({ ...regs, eax: c.eax, ecx: c.ecx, edx: c.edx, ebx: c.ebx, ebp: c.ebp, esi: c.esi, edi: c.edi, eflags: c.eflags });
        } else {
            thread.state = ThreadState.READY;
            if (!state.runQueue.includes(thread.id)) state.runQueue.push(thread.id);
        }
        const r = park.returnAddr >>> 0;
        ctx.patchRam(park.esp, [r & 0xff, (r >>> 8) & 0xff, (r >>> 16) & 0xff, (r >>> 24) & 0xff, ...park.args.subarray(0, argBytes)]);
        const [b0, b1] = park.spinBytes;
        if (!spinPatched.has(park.spinAddr) && !(b0 === 0xeb && b1 === 0xfe)) {
            spinPatched.add(park.spinAddr);
            ctx.patchRam(park.spinAddr, park.spinBytes);
        }
    }
    for (const t of state.threads) {
        if (t.state === ThreadState.WAITING && t.waitInfo?.reason === WaitReason.ASYNC_THUNK) {
            throw new CaptureRefusal(`savestate: thread ${t.id} waits on host work that cannot be re-issued`);
        }
    }
}

function refusing<T>(what: string, run: () => T): T {
    try {
        return run();
    } catch (e) {
        if (e instanceof CaptureRefusal) throw e;
        throw new CaptureRefusal(e instanceof Error ? e.message : `${what}: ${String(e)}`);
    }
}

export const KERNEL_THREAD_FIELDS = {
    basicInformation: 'save', kind: 'save', threadId: 'save', terminated: 'save', exitCode: 'save',
} as const satisfies Record<keyof KernelThreadObject, FieldPolicy>;

export const KERNEL_EVENT_FIELDS = {
    kind: 'save', manualReset: 'save', signaled: 'save', pendingWake: 'save',
} as const satisfies Record<keyof KernelEventObject, FieldPolicy>;

export const KERNEL_SEMAPHORE_FIELDS = {
    kind: 'save', count: 'save', max: 'save',
} as const satisfies Record<keyof KernelSemaphoreObject, FieldPolicy>;

export const KERNEL_MUTEX_FIELDS = {
    kind: 'save', ownerThreadId: 'save', recursion: 'save', abandoned: 'save',
} as const satisfies Record<keyof KernelMutexObject, FieldPolicy>;

const KERNEL_RECORDS = {
    thread: KERNEL_THREAD_FIELDS,
    event: KERNEL_EVENT_FIELDS,
    semaphore: KERNEL_SEMAPHORE_FIELDS,
    mutex: KERNEL_MUTEX_FIELDS,
} as const;

type KernelRecord = KernelThreadObject | KernelEventObject | KernelSemaphoreObject | KernelMutexObject;

function isKernelRecord(o: unknown): o is KernelRecord {
    return o !== null && typeof o === 'object' && Object.getPrototypeOf(o) === Object.prototype
        && Object.prototype.hasOwnProperty.call(KERNEL_RECORDS, String((o as { kind?: unknown }).kind));
}

function withoutUndefined(record: Record<string, unknown>): Record<string, SaveValue> {
    const out: Record<string, SaveValue> = {};
    for (const [k, v] of Object.entries(record)) {
        if (v === undefined) continue;
        out[k] = (v !== null && typeof v === 'object' ? { ...v } : v) as SaveValue;
    }
    return out;
}

function registerKernelRecordCodecs(): void {
    objectCodecs.add<KernelRecord>({
        tag: 'kernel-record',
        matches: isKernelRecord,
        capture: (o) => withoutUndefined(pickSaved(o as never, KERNEL_RECORDS[o.kind] as Record<string, FieldPolicy>)),
        restore: (d: Record<string, SaveValue>) => {
            const policy = KERNEL_RECORDS[d.kind as KernelRecord['kind']] as Record<string, FieldPolicy> | undefined;
            if (!policy) throw new Error(`savestate: unknown kernel record kind ${String(d.kind)}`);
            return withoutUndefined(pickSaved(d as never, policy)) as unknown as KernelRecord;
        },
    });
}

const SCHEMAS = {
    time: stateKeys<ClockState>({ nowMs: true }),
    addressSpace: {
        state: stateKeys<ReturnType<AddressSpace['captureState']>>({ nextRegionId: true, regions: true, buckets: true }),
        region: stateKeys<RegionEntry>({ id: true, base: true, size: true, perms: true, kind: true, owner: true, tag: true, allowOverlap: true, skipOverlapCheck: true, allocationId: true, allocationBase: true, allocationSize: true, allocationPerms: true, allocationProtect: true, protection: true }),
    },
    memoryManager: stateKeys<MemoryManagerState>({ allocs: true, totalAllocated: true, currentBytes: true, peakBytes: true, freeBlocks: true, largeFreeBlocks: true, bucketState: true, sysPoolArena: true, sysPoolFree: true, systemPoolGeneration: true }),
    kernel32Memory: stateKeys<Kernel32MemoryState>({ createdHeaps: true, nextCreatedHeapHandle: true, heapCompatibility: true, terminationOnCorruption: true, slabRanges: true, totalSlabBytes: true, nextSlabSize: true, virtualAllocRegions: true, decommittedPages: true, freeVirtualPages: true, vaFreeCache: true, vaProtectionTouched: true }),
    thunkGenerator: {
        state: stateKeys<ThunkGeneratorState>({ currentAddress: true, nextFunctionId: true, stubs: true, aliases: true, names: true, dataExports: true }),
        stub: stateKeys<ThunkStub>({ address: true, dllName: true, functionName: true, functionId: true, argCount: true, stackCleanupBytes: true, absentDll: true, redirectedTo: true, unbound: true }),
    },
    resources: { state: stateKeys<ResourceProviderState>({ com: true, gdi: true, kernel: true, user: true, file: true, attributes: true, addressToHandle: true, handleToAddress: true, handleToPrimaryAddress: true, surfacePtrs: true, counters: true, freeCom: true, freeUser: true, freeFile: true, comGenerations: true, userGenerations: true }), kernelRecords: KERNEL_RECORDS },
    hypercallPage: stateKeys<HypercallState>({ registered: true, enabled: true, slabControlAddr: true, mutexMirrorAddr: true, eaglTokenCfgAddr: true, eventTable: true, flsAllocated: true, flsValues: true, flsCurrentTid: true, captureHwnd: true, suspendSlots: true, suspendTable: true, wasmStringWritersOff: true, tebStubsBound: true }),
    scheduler: { state: stateKeys<SchedulerState>({ threads: true, currentThreadId: true, nextThreadId: true, mainThreadId: true, runQueue: true, bootstrapUntilFirstWait: true, bootstrapRan: true, tlsSlots: true, nextTlsIndex: true, criticalSectionOwners: true, csLockSemaphores: true, stackPool: true, stackBytesPooled: true, stackBytesReserved: true, ownedStackBases: true, mainStack: true, threadExitStubAddr: true, apcDispatchStub: true, apcDispatchGeneration: true, alertedWaitResults: true, reapQueue: true, reapRetryQueue: true, teb: true, sync: true, dllNotify: true, threadStartStubAddr: true, processAffinity: true }), thread: THREAD_FIELDS },
    timerWheel: stateKeys<ReturnType<TimerWheel['captureState']>>({ nextId: true, entries: true }),
    dispatcher: {
        state: stateKeys<ReturnType<ThunkDispatcher['captureState']>>({ wbufTail: true, asyncEpoch: true, uef: true, callbacks: true }),
        callbacks: stateKeys<ReturnType<CallbackManager['captureState']>>({ nextCallbackId: true, nextFrameId: true, stubs: true }),
    },
    cpu: CPU_FIELDS,
} as const;

interface SavedResources extends ResourceProviderState {
    fileMappings: SectionState;
}

/** Version 2, in which every view had memory of its own. */
interface FileMappingsV2 {
    names: [handle: number, mapping: number][];
    views: [base: number, mapping: number, size: number, offset: number, access: number, writable: boolean][];
}

const NO_FILE_MAPPINGS: SectionState = { sections: [], contents: [], blocks: [], views: [] };

function fromFileMappingsV2({ names, views }: FileMappingsV2): SectionState {
    const refs = [...new Set([...names, ...views].map(([, ref]) => ref))], contents = refs.map(() => false);
    const blocks: SectionState['blocks'] = [];
    return {
        sections: refs.map((ref, i) => [ref, i]), contents, blocks,
        views: views.map(([base, ref, size, offset, access, writable]) => {
            const protection = protectionOf(access), section = refs.indexOf(ref);
            const block = blocks.push([base, size, offset, isPrivate(protection) ? contents.push(false) - 1 : section, false, writable ? '' : null]) - 1;
            return [base, size, section, block, protection];
        }),
    };
}

const FILE_MAPPINGS_SCHEMA_V2 = {
    mapping: ['file', 'size', 'protect', 'name'],
    file: ['path', 'source', 'access'],
    names: ['handle', 'mappingRef'],
    views: ['base', 'mappingRef', 'size', 'offset', 'access', 'writable'],
};

const schema = (v: unknown) => v as SaveValue;

export function registerCoreParticipants(): void {
    for (const [module, reason] of Object.entries(STATELESS_MODULES)) savestateParticipants.stateless(module, reason);
    savestateParticipants.add({
        id: 'mscoree', version: 1, order: 75, covers: ['mscoree'], schema: null,
        capture: () => null,
        restore: () => {},
    });
    registerKernelRecordCodecs();
    registerKernel32Participant();
    registerUser32Participants();
    registerGdi32Participants();

    savestateParticipants.add({
        id: 'time', version: 1, order: 1, schema: schema(SCHEMAS.time),
        capture: () => save(refusing('time', () => TimeService.getInstance().captureClock())),
        restore: (s) => TimeService.getInstance().restoreClock(as<ClockState>(s)),
    });
    savestateParticipants.add({
        id: 'address-space', version: 1, order: 2, schema: schema(SCHEMAS.addressSpace),
        capture: () => {
            if (process().pageTableManager?.hasExternalDataPages()) throw new CaptureRefusal('address space: external data page mappings are not part of a v1 savestate');
            return save(process().addressSpace.captureState());
        },
        restore: (s) => {
            const p = process();
            p.addressSpace.restoreState(as(s));
            if (p.v86 instanceof WwtEmulator) {
                p.pageTableManager?.rebuildWriteMap(p.addressSpace.getFastWritableRanges());
            }
        },
    });
    savestateParticipants.add({
        id: 'memory-manager', version: 1, order: 3, schema: schema(SCHEMAS.memoryManager),
        capture: () => save(process().memory.captureState()),
        restore: (s) => process().memory.restoreState(as<MemoryManagerState>(s)),
    });
    // kernel32-memory v2: the VirtualAlloc recycler's parked blocks are live in a v1
    // snapshot's MemoryManager state with nothing recording them as parked.
    savestateParticipants.add({
        id: 'kernel32-memory', version: 2, order: 4, covers: ['kernel32'], schema: schema(SCHEMAS.kernel32Memory),
        capture: () => save(refusing('kernel32 memory', captureKernel32Memory)),
        restore: (s) => restoreKernel32Memory(as<Kernel32MemoryState>(s)),
    });
    savestateParticipants.add({
        id: 'thunk-generator', version: 2, order: 5, schema: schema(SCHEMAS.thunkGenerator),
        // v2 added the traps of missing imports; an older session bound all of them to the shared one.
        migrations: { 1: { schemaHash: '2673e673145253a5', migrate: s => s } },
        capture: () => save(process().thunkGenerator.captureState()),
        restore: (s) => process().thunkGenerator.restoreState(as<ThunkGeneratorState>(s)),
    });
    const moduleImages = moduleImagesHooks(() => ({ registry: process().moduleRegistry, loader: process().loader }));
    savestateParticipants.add({
        id: 'module-images', version: 5, order: 7, schema: schema(MODULE_IMAGES_SCHEMA),
        migrations: {
            2: {
                schemaHash: '1bddd228a57c6e8c',
                migrate: s => save({ ...as<ModuleImagesState>(s), lastDllRanges: [] }),
            },
            // v4 added the sync stubs; a session without them emits its own.
            3: { schemaHash: 'f34a9f3e18dd9b62', migrate: s => s },
            // v5 added the character stubs, in the same way.
            4: { schemaHash: 'cff2bde106adeef1', migrate: s => s },
        },
        capture: (ctx) => refusing('module images', () => moduleImages.capture(ctx)),
        verify: moduleImages.verify,
        restore: moduleImages.restore,
    });
    savestateParticipants.add({
        id: 'resources', version: 3, order: 10,
        schema: schema({
            ...SCHEMAS.resources,
            fileMappings: {
                mapping: ['file', 'size', 'protect', 'name'],
                file: ['path', 'source', 'access'],
                sections: ['mappingRef', 'contentsIndex'],
                contents: ['fileIsDeleted'],
                blocks: ['base', 'size', 'offset', 'contentsIndex', 'executable', 'sumsBlob'],
                views: ['base', 'size', 'sectionIndex', 'blockIndex', 'protection'],
            },
        }),
        migrations: {
            1: {
                schemaHash: schemaHash(schema(SCHEMAS.resources)),
                migrate: s => save({ ...as<ResourceProviderState>(s), fileMappings: NO_FILE_MAPPINGS }),
            },
            2: {
                schemaHash: schemaHash(schema({ ...SCHEMAS.resources, fileMappings: FILE_MAPPINGS_SCHEMA_V2 })),
                migrate: s => {
                    const state = as<ResourceProviderState & { fileMappings: FileMappingsV2 }>(s);
                    return save({ ...state, fileMappings: fromFileMappingsV2(state.fileMappings) });
                },
            },
        },
        capture: (ctx) => save({
            ...System.getInstance().resourceProvider.captureState(ctx.ref),
            fileMappings: sections32.capture(ctx),
        }),
        restore: (s, ctx) => {
            const state = as<SavedResources>(s);
            const { fileSystem, resourceProvider } = System.getInstance();
            resourceProvider.restoreState(state, ctx.object);
            sections32.restore(state.fileMappings, ctx, fileSystem, new Set(state.kernel.map(([, ref]) => ctx.object(ref!))));
        },
    });
    savestateParticipants.add({
        id: 'hypercall-page', version: 2, order: 11, schema: schema(SCHEMAS.hypercallPage),
        capture: () => save(hypercallDataManager.captureState()),
        restore: (s) => hypercallDataManager.restoreState(as<HypercallState>(s)),
    });
    // scheduler v4: native inline/expansion TLS and a distinct implicit vector,
    // including allocator-owned expansion/FLS blocks. Older guest layouts are incompatible.
    // v5/v6: transient anti-starvation and wait-boost fields on Thread; the saved record is unchanged.
    // v8: the affinity of the process and of each thread, all processors where it is absent.
    savestateParticipants.add({
        id: 'scheduler', version: 8, order: 20, schema: schema(SCHEMAS.scheduler),
        migrations: {
            6: {
                schemaHash: 'b9dd925ec6c3f638',
                migrate: s => save({ ...as<SchedulerState>(s), bootstrapRan: [] }),
            },
            7: { schemaHash: 'b4af1095845cf4d3', migrate: s => s },
        },
        capture: (ctx) => {
            const state = refusing('scheduler', () => System.getInstance().scheduler.captureState((o, w) => ctx.ref(o, w)));
            refusing('scheduler', () => rewindRestartableParks(state, ctx));
            return save(state);
        },
        restore: (s, ctx) => System.getInstance().scheduler.restoreState(as<SchedulerState>(s), r => ctx.object(r)),
    });
    savestateParticipants.add({
        id: 'timer-wheel', version: 1, order: 21, schema: schema(SCHEMAS.timerWheel),
        capture: () => save(refusing('timer wheel', () => System.getInstance().scheduler.timerWheel.captureState())),
        restore: (s) => System.getInstance().scheduler.timerWheel.restoreState(as<{ nextId: number; entries: number[][] }>(s)),
    });
    savestateParticipants.add({
        id: 'dispatcher', version: 1, order: 90, schema: schema(SCHEMAS.dispatcher),
        capture: () => save(refusing('dispatcher', () => process().dispatcher.captureState())),
        restore: (s) => process().dispatcher.restoreState(as(s)),
    });
    savestateParticipants.add({
        id: 'loaded-modules', version: 1, order: 98, schema: { modules: ['name'] },
        capture: () => touchedModules().sort(),
        restore: (s) => checkLoadedModules(s as string[], touchedModules()),
    });
    const engine = System.getInstance().process?.v86;
    if (engine instanceof WwtEmulator) {
        savestateParticipants.add({
            id: 'cpu', version: 2, order: 99, schema: { logical: ['format', 'memorySize', 'registers'] },
            capture: (ctx) => engine.cpu.saveRegisters(ctx.cpuOverride()),
            verify: (s) => { engine.cpu.validateRegisterSnapshot(s); },
            restore: (s) => engine.cpu.restoreRegisters(s),
        });
    } else {
        savestateParticipants.add({
            id: 'cpu', version: 1, order: 99, schema: schema(SCHEMAS.cpu),
            capture: (ctx) => captureCpu(v86Cpu(), ctx.cpuOverride()),
            restore: (s) => {
                const cpu = v86Cpu();
                restoreCpu(cpu, s);
                const { addressSpace, pageTableManager } = process();
                if (pageTableManager) {
                    pageTableManager.syncPagingFromCr0(cpuViews(cpu).cr[0]!);
                    pageTableManager.rebuildWriteMap(addressSpace.getFastWritableRanges());
                }
            },
        });
    }
}

export function checkLoadedModules(saved: readonly string[], now: readonly string[]): void {
    // Every process has ntdll, and it was in the list until it became one of those that the program asked for.
    const have = new Set(now);
    const want = new Set(saved);
    const missing = saved.filter(m => !have.has(m) && m !== 'ntdll');
    const extra = now.filter(m => !want.has(m) && m !== 'ntdll');
    if (missing.length || extra.length) {
        throw new Error(`savestate: the restored session loads different modules (missing ${missing.join(', ') || 'none'}, extra ${extra.join(', ') || 'none'})`);
    }
}

export function touchedModules(loaded: () => ReadonlyArray<{ name: string }> = loadedHleModules): string[] {
    return [...new Set(loaded().map(m => m.name))];
}

export function coverageModules(loaded: () => ReadonlyArray<{ name: string }> = loadedHleModules): string[] {
    return [...new Set(loaded().map(m => resolveThunkedDllAlias(m.name)))];
}
