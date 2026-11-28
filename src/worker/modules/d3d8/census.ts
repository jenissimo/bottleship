/**
 * D3D8 boundary census: where the guest waits on a GPU-side answer, and how many bytes of
 * guest memory a render path consumes. It sizes the stream and the fences of a render-worker
 * split, so it counts at the COM handler / adapter API boundary, where the slow thunk, the
 * FastPath and the WBUF drain converge. Read it with the `d3d8Census` harness verb.
 *
 * Setter counts are APPLIED calls: a WBUF slot that coalesced several guest calls before its
 * drain counts once, which is what a stream recorded at the API boundary would carry.
 * ApplyStateBlock replays through the setters and is counted in both places.
 */
import { D3DLOCK_DISCARD, D3DLOCK_NOOVERWRITE, D3DLOCK_READONLY } from "../d3d-common/lock-flags";

function zeroedCounters() {
    return {
        // ── Fences: calls that may wait on the GPU ────────────────────────────────
        /** LockRect of a render surface, and how each one was served. */
        rtLocks: 0,
        rtLockInvalid: 0,
        rtLockDiscard: 0,
        /** No readback needed: write-only lock, or the CPU copy is current. */
        rtLockCpuCurrent: 0,
        /** `__d3d8NoReadLockReadback`: answered from CPU bytes, readback started anyway. */
        rtLockServedStale: 0,
        /** Returned a Promise: the guest thread parked until a GPU->CPU copy landed. */
        rtLockGpuWaits: 0,
        /** GetFrontBuffer, and the calls that parked on a readback. */
        frontBufferReads: 0,
        frontBufferGpuWaits: 0,
        /** CopyRects; a render-surface source (or a destination it does not cover) whose
         *  pixels are on the GPU parks the call on a readback (`copyRectsGpuWaits`). */
        copyRects: 0,
        copyRectsFromRt: 0,
        copyRectsToRt: 0,
        copyRectsBytes: 0,
        copyRectsGpuWaits: 0,
        updateTexture: 0,
        /** D3D8DeviceAdapter.readbackSurface, the one readback path of the three callers
         *  above: answered from guest memory (the GPU had not written since), GPU round trips
         *  started (`readbackPrefetches` of them speculative), requests a prefetch already in
         *  flight served, and bytes landed. */
        readbackCpuServed: 0,
        readbackGpuTrips: 0,
        readbackPrefetches: 0,
        readbackPrefetchServed: 0,
        readbackBytes: 0,
        /** Presents, and the ones that parked the guest thread because the frame pacer had a
         *  wait (`presentPacedWaits`: of any kind, the ones that took >= 0.5 ms). Pacing waits
         *  on the display, not the GPU. */
        presents: 0,
        presentParks: 0,
        presentPacedWaits: 0,
        presentPacedUs: 0,
        /** Render-worker twin presents whose source could not leave as a frame (no texture,
         *  multisampled, not a canvas format): they reached the worker's own canvas instead. */
        frameHandoffRefused: 0,

        // ── Draws ────────────────────────────────────────────────────────────────
        drawPrimitive: 0,
        drawIndexedPrimitive: 0,
        drawPrimitiveUP: 0,
        drawIndexedPrimitiveUP: 0,
        /** Through the programmable link (vertex/pixel shader); the rest is FFP. */
        programmableDraws: 0,
        /** Decl-only multi-stream draws interleaved on the CPU into an FFP layout. */
        declInterleaveDraws: 0,
        primitives: 0,
        clears: 0,
        /** Guest bytes a draw references through stream 0 and the IB: the vertex range it
         *  names (NumVertices x stride for indexed draws) and its index range. */
        vbDrawVertexBytes: 0,
        ibDrawIndexBytes: 0,
        /** UP data: guest memory read at the call, so it rides with the draw. */
        upVertexBytes: 0,
        upIndexBytes: 0,
        /** CPU reads of guest memory inside draw paths beyond the ranges above. */
        fanGatherBytes: 0,
        declInterleaveBytes: 0,
        paletteDecodeBytes: 0,
        /** `__d3d8SourceCheck` only (d3d8-source-check.ts): VB/IB ranges draws named — every
         *  stream a draw reads, and its index range — compared against the bytes last published
         *  at Unlock. A changed range is a guest write the Lock/Unlock bracket did not cover. */
        sourceCheckRanges: 0,
        sourceCheckBytes: 0,
        sourceDrawsWhileLocked: 0,
        sourceChangedVb: 0,
        sourceChangedIb: 0,
        sourceChangedBytes: 0,

        // ── Geometry buffers ─────────────────────────────────────────────────────
        vbLocks: 0,
        ibLocks: 0,
        vbUnlocks: 0,
        ibUnlocks: 0,
        /** Range of a writable lock (what an Unlock payload would carry). */
        vbLockWriteBytes: 0,
        ibLockWriteBytes: 0,
        bufLockDiscard: 0,
        bufLockNoOverwrite: 0,
        bufLockReadOnly: 0,

        // ── Textures and surfaces ────────────────────────────────────────────────
        /** LockRect of a CPU-backed texture/image surface. */
        texLocks: 0,
        texLockReadOnly: 0,
        /** Guest pixels decoded for upload (writable Unlock, CopyRects/UpdateTexture dest). */
        texUploads: 0,
        texUploadBytes: 0,
        /** Writable Unlock of a render surface: the CPU copy becomes authoritative. */
        rtUnlockWrites: 0,

        // ── State ────────────────────────────────────────────────────────────────
        setRenderState: 0,
        setTextureStageState: 0,
        setTransform: 0,
        setTexture: 0,
        setStreamSource: 0,
        setIndices: 0,
        setVertexShader: 0,
        setPixelShader: 0,
        vsConstantCalls: 0,
        vsConstantBytes: 0,
        psConstantCalls: 0,
        psConstantBytes: 0,
        setViewport: 0,
        setMaterial: 0,
        setLight: 0,
        lightEnable: 0,
        setRenderTarget: 0,
        applyStateBlock: 0,

        // ── Lifetime ─────────────────────────────────────────────────────────────
        createTexture: 0,
        createVertexBuffer: 0,
        createIndexBuffer: 0,
        createSurface: 0,
        createShader: 0,
        releases: 0,
        destroys: 0,
    };
}

export type D3D8Census = ReturnType<typeof zeroedCounters>;

export const d3d8Census: D3D8Census = zeroedCounters();

export function resetD3D8Census(): void {
    Object.assign(d3d8Census, zeroedCounters());
}

export function snapshotD3D8Census(): D3D8Census {
    return { ...d3d8Census };
}

/** While a split render twin replays the front's calls, the counters it bumps on the way
 *  are the front's own calls a second time: they are put back when the replay ends.
 *  @transient(saved and restored within one replay) */
const replaySaved: D3D8Census = zeroedCounters();
/** @transient(balanced within one replay) */
let replayDepth = 0;
export function muteD3D8CensusForReplay(on: boolean): void {
    if (on) {
        if (replayDepth++ === 0) Object.assign(replaySaved, d3d8Census);
    } else if (--replayDepth === 0) {
        Object.assign(d3d8Census, replaySaved);
    }
}

/** One VB/IB Lock; the written range is counted where the dirty range is recorded. */
export function noteD3D8BufferLock(isIndex: boolean, flags: number): void {
    if (isIndex) d3d8Census.ibLocks++; else d3d8Census.vbLocks++;
    if (flags & D3DLOCK_DISCARD) d3d8Census.bufLockDiscard++;
    if (flags & D3DLOCK_NOOVERWRITE) d3d8Census.bufLockNoOverwrite++;
    if (flags & D3DLOCK_READONLY) d3d8Census.bufLockReadOnly++;
}
