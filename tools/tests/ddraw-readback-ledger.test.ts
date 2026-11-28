/**
 * DirectDraw's GPU-write ledger (modules/ddraw/ddraw-gpu-writes.ts): the front-side answer to
 * "serve this Lock from guest memory, or read back?" that needs no executor state. It is
 * recorded by the authority helpers and follows the STORAGE across a Flip, and until it can
 * decide alone it shadows the version authority: every needsCPUSync that the ledger would
 * answer the other way is counted in readbackCounters.ledgerDisagreements.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { GpuWriteLedger } from "../../src/worker/core/gpu/gpu-write-ledger";
import { ddrawGpuWrites } from "../../src/worker/modules/ddraw/ddraw-gpu-writes";
import {
    invalidateCpuSyncedVersion, ledgerCensus, markCpuSyncedFromGpu, readbackCounters, setAuthorityCpu, setAuthorityGpu,
    setAuthorityNone, surfaceSyncManager,
} from "../../src/worker/modules/ddraw/surface-sync";
import { rotateFlipChain } from "../../src/worker/modules/ddraw/flip-chain";
import type { RenderSurface } from "../../src/worker/modules/ddraw/com-objects";

function renderSurface(surfacePtr: number): RenderSurface {
    return {
        surfaceType: "render_surface", width: 64, height: 32, pitch: 128, caps: 0, surfacePtr,
        surfacePtrAllocated: true, attachedSurfaceAddr: 0,
        format: { flags: 0x40, bpp: 16, rMask: 0xf800, gMask: 0x07e0, bMask: 0x001f, aMask: 0 },
        gpuTexture: {} as GPUTexture, mode: "GPU_ONLY", version: 0, gpuDirty: false, everLocked: false,
        lastUploadVersion: -1, writeGeneration: 0,
    } as unknown as RenderSurface;
}

const needs = (s: RenderSurface) => surfaceSyncManager.needsCPUSync(s).needed;

beforeEach(() => { readbackCounters.reset(); ledgerCensus.reset(); });

describe("GpuWriteLedger.rotate", () => {
    test("each resource takes its successor's record; the first's lands on the last", () => {
        const ledger = new GpuWriteLedger();
        const [a, b, c] = [{}, {}, {}];
        ledger.noteGpuWrite(b);
        ledger.noteCpuWrite(c);
        const mark = ledger.checkpoint();
        ledger.noteGpuWrite(a);
        ledger.rotate([a, b, c]);
        expect([ledger.needsReadback(a), ledger.needsReadback(b), ledger.needsReadback(c)]).toEqual([true, false, true]);
        expect(ledger.cpuWroteSince(b, 0)).toBe(true);
        expect(ledger.gpuWroteSince(c, mark)).toBe(true);
    });

    test("a span shorter than the list leaves the rest alone, and a missing record moves as missing", () => {
        const ledger = new GpuWriteLedger();
        const [a, b, c] = [{}, {}, {}];
        ledger.noteGpuWrite(a);
        ledger.noteGpuWrite(c);
        ledger.rotate([a, b, c], 2);
        expect([ledger.needsReadback(a), ledger.needsReadback(b), ledger.needsReadback(c)]).toEqual([false, true, true]);
    });

    test("the next write to the resource that was written last is still recorded after a rotation", () => {
        const ledger = new GpuWriteLedger();
        const [a, b] = [{}, {}];
        ledger.noteGpuWrite(a);
        ledger.rotate([a, b]);
        ledger.noteGpuWrite(a); // `a` was the dedupe key before the rotation
        expect(ledger.needsReadback(a)).toBe(true);
    });
});

describe("the DDraw ledger follows the storage across a Flip", () => {
    test("the back buffer's GPU frame is read back from the surface that now holds it", () => {
        const front = renderSurface(0xa000), back = renderSurface(0xb000);
        setAuthorityGpu(back);
        markCpuSyncedFromGpu(front); // front's image is already in guest memory
        rotateFlipChain([front, back]);
        expect(ddrawGpuWrites.needsReadback(front)).toBe(true);
        expect(ddrawGpuWrites.needsReadback(back)).toBe(false);
        expect([needs(front), needs(back)]).toEqual([true, false]);
        expect(readbackCounters.ledgerDisagreements).toBe(0);
    });

    test("a triple-buffered ring rotates the records one position per Flip", () => {
        const ring = [renderSurface(0xa000), renderSurface(0xb000), renderSurface(0xc000)];
        setAuthorityGpu(ring[1]!);
        for (let flip = 0; flip < 3; flip++) {
            rotateFlipChain(ring);
            for (const s of ring) needs(s);
        }
        expect(ring.map((s) => ddrawGpuWrites.needsReadback(s))).toEqual([false, true, false]);
        expect(readbackCounters.ledgerDisagreements).toBe(0);
    });
});

describe("the ledger agrees with the version authority", () => {
    test("default authority follows the ledger and the flag can restore version checks", () => {
        const flags = globalThis as { __ddrawLedgerAuthority?: boolean };
        const previous = flags.__ddrawLedgerAuthority;
        try {
            flags.__ddrawLedgerAuthority = false;
            const state = renderSurface(0x5000);
            setAuthorityGpu(state);
            state.version++;
            expect(needs(state)).toBe(false);
            delete flags.__ddrawLedgerAuthority;
            expect(needs(state)).toBe(true);
        } finally {
            flags.__ddrawLedgerAuthority = previous;
        }
    });

    test("GPU write, read Locks, readback, CPU write, reset", () => {
        const s = renderSurface(0xd000);
        setAuthorityGpu(s);
        expect(needs(s)).toBe(true);
        markCpuSyncedFromGpu(s);
        expect(needs(s)).toBe(false);
        setAuthorityGpu(s);
        setAuthorityGpu(s); // a run of draws into one target
        expect(needs(s)).toBe(true);
        setAuthorityCpu(s);
        expect(needs(s)).toBe(false);
        setAuthorityGpu(s);
        setAuthorityNone(s);
        expect(needs(s)).toBe(false);
        expect(readbackCounters.ledgerDisagreements).toBe(0);
    });

    test("an async readback overtaken by a GPU write blesses neither side", () => {
        const s = renderSurface(0xe000);
        setAuthorityGpu(s);
        const version = s.version;
        const token = ddrawGpuWrites.checkpoint();
        setAuthorityGpu(s);
        expect(markCpuSyncedFromGpu(s, version, token)).toBe(false);
        expect(needs(s)).toBe(true);
        expect(ddrawGpuWrites.needsReadback(s)).toBe(true);
        expect(markCpuSyncedFromGpu(s, s.version, ddrawGpuWrites.checkpoint())).toBe(true);
        expect(needs(s)).toBe(false);
        expect(readbackCounters.ledgerDisagreements).toBe(0);
    });

    test("negative control: a version moved behind the ledger's back is counted", () => {
        const s = renderSurface(0xf000);
        setAuthorityGpu(s);
        s.version += 1; // a writer that bypasses setAuthorityCpu
        expect(needs(s)).toBe(true);
        expect(readbackCounters.ledgerDisagreements).toBe(1);
    });
});

describe("sibling propagation and the per-kind census", () => {
    test("GpuWriteLedger.copy gives the alias the source's record, and a missing record stays missing", () => {
        const ledger = new GpuWriteLedger();
        const [a, b, c] = [{}, {}, {}];
        ledger.noteGpuWrite(a);
        ledger.copy(a, b);
        expect(ledger.needsReadback(b)).toBe(true);
        ledger.noteCpuWrite(c);
        ledger.copy(c, b);
        expect(ledger.needsReadback(b)).toBe(false);
        expect(ledger.cpuWroteSince(b, 0)).toBe(true);
        ledger.copy({}, b);
        expect(ledger.cpuWroteSince(b, 0)).toBe(false);
    });

    test("a sibling that took the source's state takes its ledger record too", () => {
        const source = renderSurface(0x9000), sibling = renderSurface(0x9000);
        setAuthorityGpu(source);
        markCpuSyncedFromGpu(sibling);
        expect(ddrawGpuWrites.needsReadback(sibling)).toBe(false);
        sibling.version = source.version; // what the propagation sites assign
        invalidateCpuSyncedVersion(sibling, source);
        expect(ddrawGpuWrites.needsReadback(sibling)).toBe(true);
        invalidateCpuSyncedVersion(sibling); // no source: the memo only
        expect(ddrawGpuWrites.needsReadback(sibling)).toBe(true);
    });

    test("each decision is counted under the rule that made it, disagreements under theirs", () => {
        const s = renderSurface(0xa800);
        setAuthorityGpu(s);
        needs(s);                       // gpuLatest
        markCpuSyncedFromGpu(s);
        needs(s);                       // memoHit
        setAuthorityCpu(s);
        needs(s);                       // cpuLatest
        setAuthorityGpu(s);
        s.version += 1;                 // a writer behind the ledger's back
        needs(s);                       // cpuLatest, the ledger says yes
        expect({ ...ledgerCensus }).toMatchObject({
            gpuLatest: 1, gpuLatestDisagree: 0, memoHit: 1, memoHitDisagree: 0, cpuLatest: 2, cpuLatestDisagree: 1,
        });
        expect(readbackCounters.ledgerDisagreements).toBe(1);
    });
});

describe("a CPU copy into a GPU-written surface (IDirect3DDevice7_Load)", () => {
    test("the version authority and the ledger both serve guest memory afterwards", () => {
        const dst = renderSurface(0xd000);
        setAuthorityGpu(dst);
        expect(needs(dst)).toBe(true);
        setAuthorityCpu(dst);
        expect(ddrawGpuWrites.needsReadback(dst)).toBe(false);
        expect(needs(dst)).toBe(false);
        expect(readbackCounters.ledgerDisagreements).toBe(0);
    });

    test("a bare version bump (the old Load) leaves the ledger asking for a readback", () => {
        const dst = renderSurface(0xe000);
        setAuthorityGpu(dst);
        dst.version += 1;
        expect(needs(dst)).toBe(true);
        expect(readbackCounters.ledgerDisagreements).toBe(1);
    });
});

describe("siblings inherit the GPU-written state with the version", () => {
    test("a sibling of a GPU-only ReleaseDC upload must read back on Lock, by both authorities", () => {
        const source = renderSurface(0xf000), sibling = renderSurface(0xf000);
        markCpuSyncedFromGpu(sibling);
        setAuthorityGpu(source); // canvas -> GPU texture; guest memory never written
        sibling.version = source.version; // the propagation sites assign the version
        invalidateCpuSyncedVersion(sibling, source);
        expect(ddrawGpuWrites.needsReadback(sibling)).toBe(true);
        expect(needs(sibling)).toBe(true);
        expect(readbackCounters.ledgerDisagreements).toBe(0);
    });

    test("a sibling of a CPU write stays served from guest memory", () => {
        const source = renderSurface(0xf800), sibling = renderSurface(0xf800);
        setAuthorityGpu(source);
        setAuthorityCpu(source);
        sibling.version = source.version;
        invalidateCpuSyncedVersion(sibling, source);
        expect(needs(sibling)).toBe(false);
        expect(readbackCounters.ledgerDisagreements).toBe(0);
    });
});
