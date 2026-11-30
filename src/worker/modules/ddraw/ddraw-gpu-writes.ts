import { GpuWriteLedger } from "../../core/gpu/gpu-write-ledger";

/**
 * Which DirectDraw surfaces the GPU wrote since guest memory last held their pixels. One
 * ledger for the process, because a DDraw surface is written by Blt, Flip, Clear and D3D7
 * draws from any device. Keyed by surface state; Flip moves the records with the storage
 * (rotateFlipChain). Recorded by the authority helpers in surface-sync.ts, the single
 * owners of "the GPU wrote" / "the CPU wrote" / "a readback landed".
 */
// @transient(keyed by live surface objects; a restored surface starts CPU-authoritative)
export const ddrawGpuWrites = new GpuWriteLedger();
