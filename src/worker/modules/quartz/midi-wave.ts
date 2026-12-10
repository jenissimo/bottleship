import { hasCompressedWaves } from "@bottleship/formats/dmusic/sf2";
import { ensureGmBankSamples, loadGmBank } from "../../core/audio/gm-bank";
import { MidiRouter } from "../../core/audio/midi-router";
import type { SmfSong } from "../../core/audio/smf-events";

export const MIDI_WAVE_RATE = 32000;
const FRAME_BYTES = 4;
const MAX_PCM_BYTES = 64 * 1024 * 1024;
const BATCH_FRAMES = MIDI_WAVE_RATE;

export async function renderMidiWave(song: SmfSong): Promise<Uint8Array | null> {
    const frames = Math.ceil(song.lengthMs * MIDI_WAVE_RATE / 1000);
    const length = frames * FRAME_BYTES;
    if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_PCM_BYTES) return null;
    const bank = await loadGmBank();
    if (!bank) return null;
    if (hasCompressedWaves(bank)) await ensureGmBankSamples(bank);

    const router = new MidiRouter(MIDI_WAVE_RATE, 64);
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
    view.setUint32(24, MIDI_WAVE_RATE, true);
    view.setUint32(28, MIDI_WAVE_RATE * FRAME_BYTES, true);
    view.setUint16(32, FRAME_BYTES, true);
    view.setUint16(34, 16, true);
    ascii.encodeInto("data", wave.subarray(36, 40));
    view.setUint32(40, length, true);

    const left = new Float32Array(BATCH_FRAMES);
    const right = new Float32Array(BATCH_FRAMES);
    let cursor = 0;
    const renderTo = (end: number): void => {
        while (cursor < end) {
            const count = Math.min(BATCH_FRAMES, end - cursor);
            left.fill(0, 0, count);
            right.fill(0, 0, count);
            router.synth.render(left, right, 0, count);
            for (let i = 0; i < count; i++) {
                const offset = 44 + (cursor + i) * FRAME_BYTES;
                view.setInt16(offset, toPcm(left[i]!), true);
                view.setInt16(offset + 2, toPcm(right[i]!), true);
            }
            cursor += count;
        }
    };
    let nextYield = BATCH_FRAMES * 4;
    for (const event of song.events) {
        const sample = Math.min(frames, Math.round(event.ms * MIDI_WAVE_RATE / 1000));
        renderTo(sample);
        if (event.sysex) router.systemExclusive(event.sysex);
        else {
            router.shortMessage(event.message, event.ms);
            router.flush();
        }
        if (cursor >= nextYield) {
            await new Promise<void>(resolve => setTimeout(resolve, 0));
            nextYield = cursor + BATCH_FRAMES * 4;
        }
    }
    renderTo(frames);
    return wave;
}

function toPcm(sample: number): number {
    return Math.max(-32768, Math.min(32767, Math.round(sample * 32768)));
}
