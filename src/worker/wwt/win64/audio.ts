import {
    createAudioRingBuffer, getCtrl, setCtrl, CTRL_BLOCK_BYTES, CTRL_DATA_LENGTH, CTRL_FLAGS,
    CTRL_LOOP_MODE, CTRL_PLAY_CURSOR, CTRL_STATE, CTRL_WRITE_CURSOR,
    FLAG_CIRCULAR, FLAG_HOST_HOLD, FLAG_STREAMING, STATE_PLAYING, STATE_STOPPED,
} from "../../../audio/audio-ring-buffer";
import { registerHostRing } from "../../core/audio/host-audio";
import { ensureAudioStatsSab } from "../../modules/audio-stats-sab";
import type { Win64Handler } from "./abi";
import type { Win64Machine } from "./machine";
import type { Win64Threads } from "./threads";
import { WRITE } from "./memory";

const CAPACITY = 256 * 1024;
const DONE = 1, PREPARED = 2, INQUEUE = 16;
const BADDEVICEID = 2, INVALHANDLE = 5, NOTSUPPORTED = 8, INVALFLAG = 10, INVALPARAM = 11;
const BADFORMAT = 32, STILLPLAYING = 33, UNPREPARED = 34;
const messages: Record<number, string> = {
    0: "No error.", 2: "A device ID has been used that is out of range for your system.",
    5: "The specified device handle is invalid.", 8: "The specified function is not supported.",
    10: "An invalid flag was passed.", 11: "An invalid parameter was passed.",
    32: "The specified format is not supported or cannot be translated.",
    33: "There are still data blocks in the queue.", 34: "The wave header was not prepared.",
};

interface WaveDevice {
    id: number;
    event: number;
    format: { channels: number; sampleRate: number; bitsPerSample: number };
    retired: boolean;
    sab: SharedArrayBuffer;
    data: Uint8Array;
    align: number;
    written: number;
    played: number;
    queue: { header: bigint; data: bigint; start: number; end: number }[];
}

export function installWin64Audio(machine: Win64Machine, threads: Win64Threads) {
    const { memory } = machine;
    const api = (name: string, fn: Win64Handler) => machine.imports.define("winmm.dll", name, fn);
    const devices = new Map<bigint, WaveDevice>();
    const stats = { opened: 0, submitted: 0, completed: 0, cancelled: 0, bytesWritten: 0, bytesPlayed: 0 };
    let next = 0x60000000;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function finish(d: WaveDevice, cancelled: boolean) {
        const ptr = d.queue.shift()!.header + 24n;
        if (memory.valid(ptr, 4, WRITE)) memory.set32(ptr, (memory.u32(ptr) & ~INQUEUE) | DONE);
        if (cancelled) ++stats.cancelled;
        else ++stats.completed;
        if (d.event) threads.setEvent(d.event);
    }
    function pump(d: WaveDevice) {
        if (d.retired) return;
        // Keep one frame empty so the modulo cursors always distinguish full from empty.
        const advance = (getCtrl(d.sab, CTRL_PLAY_CURSOR) - d.played % CAPACITY + CAPACITY) % CAPACITY;
        if (advance <= d.written - d.played) {
            d.played += advance;
            stats.bytesPlayed += advance;
        }
        while (d.queue.length && d.queue[0].end <= d.played) finish(d, false);
        if (!d.queue.length) {
            setCtrl(d.sab, CTRL_STATE, STATE_STOPPED);
            return;
        }
        const limit = d.played + CAPACITY - d.align;
        for (const q of d.queue) {
            const end = Math.min(limit, q.end);
            while (d.written < end) {
                const offset = d.written % CAPACITY, length = Math.min(end - d.written, CAPACITY - offset);
                d.data.set(memory.bytes(q.data + BigInt(d.written - q.start), length), offset);
                d.written += length;
                stats.bytesWritten += length;
            }
            if (d.written >= limit) break;
        }
        setCtrl(d.sab, CTRL_WRITE_CURSOR, d.written % CAPACITY);
        setCtrl(d.sab, CTRL_STATE, STATE_PLAYING);
        if (timer === undefined) timer = setTimeout(poll, 10);
    }
    function poll() {
        timer = undefined;
        for (const d of devices.values()) if (d.queue.length) pump(d);
    }
    function ring(id: number, format: WaveDevice["format"]) {
        const sab = createAudioRingBuffer(CAPACITY, format, true);
        setCtrl(sab, CTRL_FLAGS, FLAG_CIRCULAR | FLAG_STREAMING | FLAG_HOST_HOLD);
        setCtrl(sab, CTRL_DATA_LENGTH, CAPACITY);
        setCtrl(sab, CTRL_LOOP_MODE, -1);
        ensureAudioStatsSab();
        registerHostRing(id, sab, { api: "waveOut" });
        return sab;
    }
    function retire(d: WaveDevice) {
        if (d.retired) return;
        setCtrl(d.sab, CTRL_STATE, STATE_STOPPED);
        self.postMessage({ type: "audio_unregister", payload: { id: d.id } });
        d.retired = true;
    }
    function close(d: WaveDevice) {
        retire(d);
        devices.delete(BigInt(d.id));
        if (d.event) threads.setEvent(d.event);
    }

    api("waveOutGetNumDevs", () => 1);
    api("waveOutGetErrorTextA", c => {
        const text = messages[c.u32(0)], size = c.u32(2);
        if (text === undefined) return 9;
        if (!size) return 0;
        const length = Math.min(text.length, size - 1);
        if (!memory.valid(c.arg(1), length + 1, WRITE)) return INVALPARAM;
        const out = memory.bytes(c.arg(1), length + 1, WRITE);
        for (let i = 0; i < length; ++i) out[i] = text.charCodeAt(i);
        out[length] = 0;
        return 0;
    });
    api("waveOutOpen", c => {
        const flags = c.u32(5), callback = flags & 0x70000;
        if (c.u32(1) !== 0 && c.u32(1) !== 0xffffffff) return BADDEVICEID;
        if (!memory.valid(c.arg(2), 16)) return INVALPARAM;
        if (flags & ~0x7000f) return INVALFLAG;
        if (callback && callback !== 0x50000) return NOTSUPPORTED;
        const fmt = memory.view(c.arg(2), 16);
        const channels = fmt.getUint16(2, true), sampleRate = fmt.getUint32(4, true);
        const align = fmt.getUint16(12, true), bitsPerSample = fmt.getUint16(14, true);
        if (fmt.getUint16(0, true) !== 1 || (channels !== 1 && channels !== 2) || !sampleRate ||
            (bitsPerSample !== 8 && bitsPerSample !== 16) || align !== channels * bitsPerSample / 8 ||
            fmt.getUint32(8, true) !== sampleRate * align) return BADFORMAT;
        if (flags & 1) return 0;
        if (!memory.valid(c.arg(0), 8, WRITE)) return INVALPARAM;
        const event = callback ? c.handle(3) : 0;
        if (callback && !threads.setEvent(event)) return INVALHANDLE;
        const id = next++, format = { channels, sampleRate, bitsPerSample };
        const sab = ring(id, format);
        devices.set(BigInt(id), { id, event, sab, format, retired: false, data: new Uint8Array(sab, CTRL_BLOCK_BYTES),
            align, written: 0, played: 0, queue: [] });
        memory.set64(c.arg(0), BigInt(id));
        ++stats.opened;
        return 0;
    });
    for (const op of ["PrepareHeader", "UnprepareHeader", "Write"]) api("waveOut" + op, c => {
        const d = devices.get(c.arg(0)), header = c.arg(1);
        if (!d) return INVALHANDLE;
        if (c.u32(2) < 48 || !memory.valid(header, 48, WRITE)) return INVALPARAM;
        pump(d);
        const flags = memory.u32(header + 24n);
        if (op === "UnprepareHeader") {
            if (flags & INQUEUE) return STILLPLAYING;
            memory.set32(header + 24n, flags & ~PREPARED);
            return 0;
        }
        const data = memory.u64(header), length = memory.u32(header + 8n);
        if (!memory.valid(data, length)) return INVALPARAM;
        if (op === "PrepareHeader") {
            memory.set32(header + 24n, flags | PREPARED);
            return 0;
        }
        if (!(flags & PREPARED)) return UNPREPARED;
        if (flags & INQUEUE) return STILLPLAYING;
        if (flags & 12) return NOTSUPPORTED;
        if (d.retired) {
            d.sab = ring(d.id, d.format);
            d.data = new Uint8Array(d.sab, CTRL_BLOCK_BYTES);
            d.retired = false;
        }
        const start = d.queue.at(-1)?.end ?? d.written;
        d.queue.push({ header, data, start, end: start + length - length % d.align });
        memory.set32(header + 24n, (flags & ~DONE) | INQUEUE);
        ++stats.submitted;
        pump(d);
        return 0;
    });
    api("waveOutReset", c => {
        const d = devices.get(c.arg(0));
        if (!d) return INVALHANDLE;
        pump(d);
        // An in-flight worklet quantum may still publish its cursor into the retired SAB.
        if (d.written) retire(d);
        d.played = d.written = 0;
        while (d.queue.length) finish(d, true);
        return 0;
    });
    api("waveOutClose", c => {
        const d = devices.get(c.arg(0));
        if (!d) return INVALHANDLE;
        pump(d);
        if (d.queue.length) return STILLPLAYING;
        close(d);
        return 0;
    });
    return { stats, dispose() {
        if (timer !== undefined) clearTimeout(timer);
        for (const d of devices.values()) close(d);
    } };
}
