/**
 * Opt-in (`setWorkerFlag('__d3d8SourceCheck', true)`) check of the assumption a render-worker
 * split rests on: a VB/IB's bytes change only inside Lock/Unlock, so shipping the locked range at
 * Unlock is enough. Each checked buffer keeps a shadow of the bytes last published at Unlock; a
 * draw compares the range it names against it. A mismatch is a guest write outside the
 * Lock/Unlock bracket (or outside the locked range) that a split would never see.
 *
 * Off by default: the compare touches every byte a draw names (megabytes per frame) and the
 * shadow doubles the buffer storage.
 */
import { d3d8Census } from "../../../modules/d3d8/census";

interface Shadow {
    bytes: Uint8Array;
    /** Union of the writable locks open since the last Unlock; end <= start means none. */
    lockStart: number;
    lockEnd: number;
}

/** @transient(diagnostic shadows keyed by live buffer objects) */
const shadows = new WeakMap<object, Shadow>();

export function sourceCheckEnabled(): boolean {
    return (globalThis as { __d3d8SourceCheck?: boolean }).__d3d8SourceCheck === true;
}

interface GuestBuffer { guestPtr: number; size: number }

function shadowOf(buffer: GuestBuffer, mem: Uint8Array): Shadow | null {
    let s = shadows.get(buffer);
    if (s) return s;
    if (buffer.guestPtr + buffer.size > mem.length) return null;
    // First sight is the baseline: what the guest wrote before we watched cannot be judged.
    s = { bytes: mem.slice(buffer.guestPtr, buffer.guestPtr + buffer.size), lockStart: 0, lockEnd: 0 };
    shadows.set(buffer, s);
    return s;
}

/** A writable Lock of [start, end). */
export function noteSourceLock(buffer: GuestBuffer, start: number, end: number, mem: Uint8Array): void {
    const s = shadowOf(buffer, mem);
    if (!s) return;
    if (s.lockEnd > s.lockStart) {
        s.lockStart = Math.min(s.lockStart, start);
        s.lockEnd = Math.max(s.lockEnd, end);
    } else {
        s.lockStart = start;
        s.lockEnd = end;
    }
}

/** Unlock publishes the locked range: these are the bytes a split would ship. */
export function noteSourceUnlock(buffer: GuestBuffer, mem: Uint8Array): void {
    const s = shadows.get(buffer);
    if (!s || s.lockEnd <= s.lockStart) return;
    const from = buffer.guestPtr + s.lockStart, to = buffer.guestPtr + s.lockEnd;
    if (to <= mem.length) s.bytes.set(mem.subarray(from, to), s.lockStart);
    s.lockStart = s.lockEnd = 0;
}

/** A draw reads [start, start+bytes) of `buffer`; `writeLocked` = a writable lock is still open. */
export function checkDrawSource(
    buffer: GuestBuffer, start: number, bytes: number, isIndex: boolean, writeLocked: boolean, mem: Uint8Array,
): void {
    if (bytes <= 0 || start < 0 || start + bytes > buffer.size) return;
    const s = shadowOf(buffer, mem);
    if (!s) return;
    d3d8Census.sourceCheckRanges++;
    d3d8Census.sourceCheckBytes += bytes;
    if (writeLocked) { d3d8Census.sourceDrawsWhileLocked++; return; }
    const base = buffer.guestPtr + start;
    const shadow = s.bytes;
    let first = -1, last = -1;
    for (let i = 0; i < bytes; i++) {
        if (mem[base + i] !== shadow[start + i]) { if (first < 0) first = i; last = i; }
    }
    if (first < 0) return;
    if (isIndex) d3d8Census.sourceChangedIb++; else d3d8Census.sourceChangedVb++;
    d3d8Census.sourceChangedBytes += last - first + 1;
    // Re-baseline so one stray write is counted once, not at every later draw.
    shadow.set(mem.subarray(base + first, base + last + 1), start + first);
}
