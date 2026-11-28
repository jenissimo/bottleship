import { isValidAddress } from "../../../core/memory/address-guard";
import type { DDrawContext } from "../context";

/** @transient(harness-only samples keyed by the session's context) */
export const ddrawTransferSamples = new WeakMap<DDrawContext, DDrawTransferCensus>();

export interface DDrawTransferCensus {
    startPresent: number;
    copyGeometry: boolean;
    packetDraws: number;
    draws: number;
    indexedDraws: number;
    invalidRanges: number;
    declaredVertexBytes: number;
    referencedVertexBytes: number;
    indexBytes: number;
}

export interface DDrawGeometryPacket {
    bytes: Uint8Array;
    vertexOffset: number;
    vertexCount: number;
    indexOffset: number;
}

export function startDDrawTransferCensus(startPresent: number, copyGeometry: boolean): DDrawTransferCensus {
    return {
        startPresent, copyGeometry, packetDraws: 0, draws: 0, indexedDraws: 0, invalidRanges: 0,
        declaredVertexBytes: 0, referencedVertexBytes: 0, indexBytes: 0,
    };
}

/**
 * Exact contiguous geometry spans at the DDraw draw boundary. A render worker
 * can rebase WORD indices and copy [minIndex, maxIndex] instead of the declared
 * vertex window. These counts measure geometry before buffer reuse or compression.
 */
export function sampleDDrawGeometry(
    census: DDrawTransferCensus, mem: Uint8Array, vertexPtr: number, vertexCount: number,
    stride: number, indexPtr: number, indexCount: number,
): DDrawGeometryPacket | undefined {
    census.draws++;
    if (indexPtr) census.indexedDraws++;
    const declaredBytes = vertexCount * stride;
    const indexBytes = indexPtr ? indexCount * 2 : 0;
    // A replay uses the executor's legacy guest-range permissions before handing off bytes.
    const perms = census.copyGeometry ? "rw" : "r";
    if (vertexCount <= 0 || stride <= 0 || !Number.isSafeInteger(declaredBytes) ||
        (indexPtr && (indexCount <= 0 || !Number.isSafeInteger(indexBytes) ||
            indexPtr + indexBytes > mem.length || !isValidAddress(mem, indexPtr, indexBytes, perms)))) {
        census.invalidRanges++;
        return;
    }

    let firstVertex = 0;
    let lastVertex = vertexCount - 1;
    const indices = indexPtr ? new DataView(mem.buffer, mem.byteOffset + indexPtr, indexBytes) : undefined;
    if (indices) {
        firstVertex = 0xffff;
        lastVertex = 0;
        for (let i = 0; i < indexBytes; i += 2) {
            const index = indices.getUint16(i, true);
            firstVertex = Math.min(firstVertex, index);
            lastVertex = Math.max(lastVertex, index);
        }
    }
    const spanCount = lastVertex - firstVertex + 1;
    const spanBytes = spanCount * stride;
    const spanStart = vertexPtr + firstVertex * stride;
    if (lastVertex >= vertexCount || spanStart + spanBytes > mem.length ||
        !isValidAddress(mem, spanStart, spanBytes, perms)) {
        census.invalidRanges++;
        return;
    }
    census.declaredVertexBytes += declaredBytes;
    census.referencedVertexBytes += spanBytes;
    census.indexBytes += indexBytes;
    if (!census.copyGeometry) return;

    // Keep offset 0 reserved and the vertex data word-aligned for the executor.
    const vertexOffset = 4;
    const indexOffset = vertexOffset + spanBytes;
    const bytes = new Uint8Array(indexOffset + indexBytes);
    bytes.set(mem.subarray(spanStart, spanStart + spanBytes), vertexOffset);
    if (indices) {
        const rebased = new DataView(bytes.buffer, indexOffset, indexBytes);
        for (let i = 0; i < indexBytes; i += 2) {
            rebased.setUint16(i, indices.getUint16(i, true) - firstVertex, true);
        }
    }
    census.packetDraws++;
    return { bytes, vertexOffset, vertexCount: spanCount, indexOffset };
}
