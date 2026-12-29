import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { decodeAudioFile, decodeStreamFile } from '../../src/worker/modules/mss32/audio-decode';
import { openVfsStreamFromHandle } from '../../src/worker/modules/mss32/stream-engine';
import { isMp3 } from '../../src/worker/modules/mss32/helpers';
import type { MSSContext } from '../../src/worker/modules/mss32/context';
import type { MSSSample, MSSStream } from '../../src/worker/modules/mss32/types';
import { System } from '../../src/worker/core/system';
import { Mem } from '../../src/worker/core/memory/mem-accessor';
import { probeAudio } from '@bottleship/formats/audio';
import { BufferSource } from '@bottleship/formats/unpack/source';
const ownWave = new Uint8Array(readFileSync(new URL('../fixtures/mss-wave-mp3/own-tone.wav', import.meta.url)));
/** The MP3 without the WAVE around it. */
function payload(wave: Uint8Array): Uint8Array {
    const { dataStart, dataEnd } = probeAudio(new BufferSource(wave))!;
    return wave.slice(dataStart, dataEnd);
}
function repeatPayload(wave: Uint8Array, count: number): Uint8Array {
    const info = probeAudio(new BufferSource(wave))!;
    const payload = wave.subarray(info.dataStart, info.dataEnd);
    const out = new Uint8Array(info.dataStart + payload.length * count);
    out.set(wave.subarray(0, info.dataStart));
    const view = new DataView(out.buffer);
    view.setUint32(4, out.length - 8, true);
    view.setUint32(info.dataStart - 4, payload.length * count, true);
    for (let at = 12; at + 8 < info.dataStart;) {
        const size = view.getUint32(at + 4, true);
        if (String.fromCharCode(...out.subarray(at, at + 4)) === "fact")
            view.setUint32(at + 8, view.getUint32(at + 8, true) * count, true);
        at += 8 + size + (size & 1);
    }
    for (let i = 0; i < count; i++)
        out.set(payload, info.dataStart + i * payload.length);
    return out;
}
function fixture() {
    const mem = new Uint8Array(0x10000);
    Mem.bind(() => mem);
    const ctx = {
        process: {
            getCurrentMemory: () => mem
        }, streams: new Map(), streamsById: new Map(), streamCallbacks: new Map()
    } as unknown as MSSContext;
    const sample = {
        id: 1, handle: 0x1000, fileData: ownWave.slice(), decodedData: null, sampleRate: 22050, channels: 1, bitsPerSample: 16, formatTag: 1, blockAlign: 2, volume: 127, pan: 64, playbackRate: 1, loopCount: 1, isPlaying: false, isStopped: false, pendingStart: false, position: 0, fileDataAllocated: false
    } as MSSSample;
    return {
        ctx, mem, sample
    };
}
describe('Miles WAVE_FORMAT_MPEGLAYER3', () => {
    test('own valid RIFF/MP3 sample uses the encoded decoder with source rate and PCM duration', () => {
        const { ctx, mem, sample } = fixture(), before = sample.fileData!.slice();
        const wave = probeAudio(new BufferSource(before));
        expect(wave?.formatTag).toBe(0x55);
        decodeAudioFile(ctx, sample);
        expect(sample.fileFormat).toBe('mp3');
        expect(isMp3(sample.fileData!)).toBe(true);
        expect(sample.sampleRate).toBe(22050);
        expect(sample.channels).toBe(1);
        expect(sample.encodedDurationMs).toBeGreaterThan(200);
        expect(sample.encodedDurationMs).toBeLessThan(400);
        expect(sample.pcmBytes).toBeGreaterThan(8000);
        expect(new DataView(mem.buffer).getUint32(sample.handle + 0x14, true)).toBe(sample.pcmBytes!);
        expect(ownWave).toEqual(before);
    });
    test('own valid RIFF/MP3 stream takes the existing encoded host path', () => {
        const { ctx, sample } = fixture();
        const stream = {
            ...sample, filename: 'own-tone.wav'
        } as unknown as MSSStream;
        expect(decodeStreamFile(ctx, stream)).toBe(true);
        expect(stream.fileFormat).toBe('mp3');
        expect(isMp3(stream.fileData!)).toBe(true);
        expect(stream.sampleRate).toBe(22050);
        expect(stream.pcmBytes).toBeGreaterThan(8000);
    });
    test('a WAVE tag alone does not reinterpret non-MPEG data as encoded audio', () => {
        const { ctx, sample } = fixture();
        const info = probeAudio(new BufferSource(sample.fileData!))!;
        sample.fileData!.fill(0, info.dataStart, info.dataEnd);
        decodeAudioFile(ctx, sample);
        expect(sample.fileFormat).toBe('unknown');
        expect(sample.decodedData).toBeNull();
    });
    test.each([['resident', 'RIFF'], ['cold', 'RIFF'], ['resident', 'bare MP3 of a given size'], ['cold', 'bare MP3 of a given size']])('a positioned borrowed handle bounds its audio and keeps the owner cursor (%s, %s)', async (mode, kind) => {
        const { ctx, sample } = fixture();
        const stream = {
            ...sample, filename: 'borrowed'
        } as unknown as MSSStream;
        ctx.streams.set(stream.handle, stream);
        const wave = repeatPayload(ownWave, 64), isWave = kind === 'RIFF', embedded = isWave ? wave : payload(wave), origin = 123, archive = new Uint8Array(origin + embedded.length + 307);
        archive.fill(0x71);
        archive.set(embedded, origin);
        const owner = {
            kind: 'file', path: 'C:\\own-container.rez', position: origin
        };
        const system = System.getInstance() as unknown as {
            fileSystem: unknown;
            resourceProvider: unknown;
        }, saved = {
            fileSystem: system.fileSystem, resourceProvider: system.resourceProvider
        };
        const read = (f: typeof owner, n: number) => {
            const a = f.position;
            f.position = Math.min(archive.length, a + n);
            return archive.subarray(a, f.position);
        };
        system.fileSystem = {
            tell: (f: typeof owner) => f.position, getFileSize: () => archive.length, duplicateHandle: (f: typeof owner, p: number) => ({
                ...f, position: p
            }), readSync: (f: typeof owner, n: number) => mode === 'cold' ? null : read(f, n), read: async (f: typeof owner, n: number) => read(f, n), setPosition: (f: typeof owner, p: number) => {
                f.position = p;
            }
        };
        system.resourceProvider = {
            getFileHandle: (id: number) => id === 77 ? {
                vfsHandle: owner
            } : undefined
        };
        try {
            expect(await openVfsStreamFromHandle(ctx, stream, 77, isWave ? -1 : embedded.length)).toBe(true);
            expect(owner.position).toBe(origin);
            expect(stream.fileFormat).toBe('mp3');
            expect(isMp3(stream.fileData!)).toBe(true);
            expect(stream.fileData!.length).toBe(payload(wave).length);
            expect(stream.embedded).toEqual({ at: origin, length: embedded.length });
            expect(stream.filename).toBe(owner.path);
            expect(archive.subarray(origin, origin + embedded.length)).toEqual(embedded);
        }
        finally {
            Object.assign(system, saved);
        }
    });
});
