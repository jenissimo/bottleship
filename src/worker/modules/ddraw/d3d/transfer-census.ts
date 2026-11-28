import { isValidAddress } from "../../../core/memory/address-guard";
import type { DDrawContext } from "../context";

/** @transient(harness-only samples keyed by the session's context) */
export const ddrawTransferSamples = new WeakMap<DDrawContext, DDrawTransferCensus>();

export interface DDrawTransferCensus {
    startPresent: number;
    draws: number;
    indexedDraws: number;
    invalidRanges: number;
    declaredVertexBytes: number;
    referencedVertexBytes: number;
    indexBytes: number;
}

export function startDDrawTransferCensus(startPresent: number): DDrawTransferCensus {
    return {
        startPresent, draws: 0, indexedDraws: 0, invalidRanges: 0,
        declaredVertexBytes: 0, referencedVertexBytes: 0, indexBytes: 0,
    };
}

/**
 * Exact contiguous geometry spans at the DDraw draw boundary. A render worker
 * can rebase WORD indices and copy [minIndex, maxIndex] instead of the declared
 * vertex window. These counts measure geometry before buffer reuse or compression.
 */
export function countDDrawGeometry(
    census: DDrawTransferCensus, mem: Uint8Array, vertexPtr: number, vertexCount: number,
    stride: number, indexPtr: number, indexCount: number,
): void {
    census.draws++;
    if (indexPtr) census.indexedDraws++;
    const declaredBytes = vertexCount * stride;
    const indexBytes = indexCount * 2;
    if (vertexCount <= 0 || stride <= 0 || !Number.isSafeInteger(declaredBytes) ||
        (indexPtr && (indexCount <= 0 || !Number.isSafeInteger(indexBytes) ||
            indexPtr + indexBytes > mem.length || !isValidAddress(mem, indexPtr, indexBytes, "r")))) {
        census.invalidRanges++;
        return;
    }

    let firstVertex = 0;
    let lastVertex = vertexCount - 1;
    if (indexPtr) {
        const indices = new DataView(mem.buffer, mem.byteOffset + indexPtr, indexBytes);
        firstVertex = 0xffff;
        lastVertex = 0;
        for (let i = 0; i < indexBytes; i += 2) {
            const index = indices.getUint16(i, true);
            firstVertex = Math.min(firstVertex, index);
            lastVertex = Math.max(lastVertex, index);
        }
    }
    const spanBytes = (lastVertex - firstVertex + 1) * stride;
    const spanStart = vertexPtr + firstVertex * stride;
    if (lastVertex >= vertexCount || spanStart + spanBytes > mem.length ||
        !isValidAddress(mem, spanStart, spanBytes, "r")) {
        census.invalidRanges++;
        return;
    }
    census.declaredVertexBytes += declaredBytes;
    census.referencedVertexBytes += spanBytes;
    if (indexPtr) census.indexBytes += indexBytes;
}
