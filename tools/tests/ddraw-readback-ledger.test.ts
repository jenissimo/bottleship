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
    markCpuSyncedFromGpu, readbackCounters, setAuthorityCpu, setAuthorityGpu, setAuthorityNone, surfaceSyncManager,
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

beforeEach(() => readbackCounters.reset());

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
        expect(needs(s)).toBe(false);
        expect(readbackCounters.ledgerDisagreements).toBe(1);
    });
});
