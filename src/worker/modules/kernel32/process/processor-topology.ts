import { guestProcessorCount, guestProcessorMask } from "../../../core/guest-cpu-identity";

/** LOGICAL_PROCESSOR_RELATIONSHIP. */
export const RELATION_PROCESSOR_CORE = 0;
export const RELATION_NUMA_NODE = 1;
export const RELATION_CACHE = 2;
export const RELATION_PROCESSOR_PACKAGE = 3;

/** PROCESSOR_CACHE_TYPE. */
const CACHE_UNIFIED = 0, CACHE_INSTRUCTION = 1, CACHE_DATA = 2;

export interface ProcessorCache { level: number; ways: number; lineBytes: number; bytes: number; type: number }
export interface ProcessorRelation { kind: number; mask: number; cache?: ProcessorCache }

const CORE_CACHES: readonly ProcessorCache[] = [CACHE_DATA, CACHE_INSTRUCTION]
    .map(type => ({ level: 1, ways: 8, lineBytes: 64, bytes: 32 << 10, type }));
const SHARED_CACHE: ProcessorCache = { level: 2, ways: 16, lineBytes: 64, bytes: 4 << 20, type: CACHE_UNIFIED };

/**
 * The topology that CPUID leaf 4 describes too (lift_cpuid in the WWT compiler): each processor is a
 * core of the one package, not a second thread of a core. Programs start fewer threads for those.
 */
export function processorRelations(): ProcessorRelation[] {
    const mask = guestProcessorMask();
    const cores = Array.from({ length: guestProcessorCount() }, (_, i) => 1 << i).flatMap(core => [
        { kind: RELATION_PROCESSOR_CORE, mask: core },
        ...CORE_CACHES.map(cache => ({ kind: RELATION_CACHE, mask: core, cache })),
    ]);
    return [...cores, { kind: RELATION_CACHE, mask, cache: SHARED_CACHE },
        { kind: RELATION_PROCESSOR_PACKAGE, mask }, { kind: RELATION_NUMA_NODE, mask }];
}

/** CACHE_DESCRIPTOR, which CACHE_RELATIONSHIP starts with. */
export function writeCacheDescriptor(view: DataView, at: number, { level, ways, lineBytes, bytes, type }: ProcessorCache): void {
    view.setUint8(at, level);
    view.setUint8(at + 1, ways);
    view.setUint16(at + 2, lineBytes, true);
    view.setUint32(at + 4, bytes, true);
    view.setUint32(at + 8, type, true);
}
