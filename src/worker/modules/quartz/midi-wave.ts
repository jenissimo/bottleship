import { hasCompressedWaves } from "@bottleship/formats/dmusic/sf2";
import type { DlsCollection } from "@bottleship/formats/dmusic/dls";
import { ensureGmBankSamples, loadGmBank } from "../../core/audio/gm-bank";
import { MidiRouter } from "../../core/audio/midi-router";
import type { SmfSong } from "../../core/audio/smf-events";

const MIDI_WAVE_RATES = [32000, 24000, 16000, 8000];
const FRAME_BYTES = 4;
const MAX_PCM_BYTES = 64 * 1024 * 1024;
const CHUNK_FRAMES = 8192;
const FRAMES_PER_TURN = 32768;

export interface MidiWaveOptions {
    cancelled?: () => boolean;
    bank?: DlsCollection | null;
}

export async function renderMidiWave(
    song: SmfSong,
    options: MidiWaveOptions = {},
): Promise<{ bytes: Uint8Array; sampleRate: number } | null> {
    if (!Number.isFinite(song.lengthMs) || song.lengthMs <= 0) return null;
    const sampleRate = MIDI_WAVE_RATES.find(rate => Math.ceil(song.lengthMs * rate / 1000) * FRAME_BYTES <= MAX_PCM_BYTES);
    if (!sampleRate) return null;
    const frames = Math.ceil(song.lengthMs * sampleRate / 1000);
    const length = frames * FRAME_BYTES;
    const cancelled = options.cancelled ?? (() => false);
    const bank = options.bank !== undefined ? options.bank : await loadGmBank();
    if (!bank || cancelled()) return null;
    if (hasCompressedWaves(bank)) await ensureGmBankSamples(bank);
    if (cancelled()) return null;

    const router = new MidiRouter(sampleRate, 64);
    router.setBank(bank);
    const wave = new Uint8Array(44 + length);
    const view = new DataView(wave.buffer);
    const ascii = new TextEncoder();
    ascii.encodeInto("RIFF", wave.subarray(0, 4));
    view.setUint32(4, wave.length - 8, true);
    ascii.encodeInto("WAVEfmt ", wave.subarray(8, 16));
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 2, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * FRAME_BYTES, true);
    view.setUint16(32, FRAME_BYTES, true);
    view.setUint16(34, 16, true);
    ascii.encodeInto("data", wave.subarray(36, 40));
    view.setUint32(40, length, true);

    const left = new Float32Array(CHUNK_FRAMES);
    const right = new Float32Array(CHUNK_FRAMES);
    let cursor = 0;
    let nextYield = FRAMES_PER_TURN;
    const renderTo = async (end: number): Promise<boolean> => {
        while (cursor < end) {
            const count = Math.min(CHUNK_FRAMES, end - cursor);
            left.fill(0, 0, count);
            right.fill(0, 0, count);
            router.synth.render(left, right, 0, count);
            for (let i = 0; i < count; i++) {
                const offset = 44 + (cursor + i) * FRAME_BYTES;
                view.setInt16(offset, toPcm(left[i]!), true);
                view.setInt16(offset + 2, toPcm(right[i]!), true);
            }
            cursor += count;
            if (cursor >= nextYield) {
                await new Promise<void>(resolve => setTimeout(resolve, 0));
                nextYield = cursor + FRAMES_PER_TURN;
                if (cancelled()) return false;
            }
        }
        return !cancelled();
    };
    for (const event of song.events) {
        const sample = Math.min(frames, Math.round(event.ms * sampleRate / 1000));
        if (!await renderTo(sample)) return null;
        if (event.sysex) router.systemExclusive(event.sysex);
        else {
            router.shortMessage(event.message, event.ms);
            router.flush();
        }
    }
    if (!await renderTo(frames)) return null;
    return { bytes: wave, sampleRate };
}

function toPcm(sample: number): number {
    return Math.max(-32768, Math.min(32767, Math.round(sample * 32768)));
}
