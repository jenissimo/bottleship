/**
 * The split D3D9 call-stream codec: arguments survive the trip unchanged, typed arrays are
 * COPIED at encode time (the guest may overwrite the source the moment the call returns), and
 * anything that must not cross — a class instance, a view over all of guest memory — throws at
 * the call that tried.
 */

import { describe, expect, it } from 'bun:test';
import { SplitDecoder, SplitEncoder, SPLIT_MAX_TYPED_BYTES, type SplitRefTable } from '../../src/worker/render/split/codec';

const noRefs: SplitRefTable = { idOf: () => undefined, twinOf: () => undefined };

function roundTrip(values: unknown[], refs: SplitRefTable = noRefs): unknown[] {
    const enc = new SplitEncoder(refs);
    for (const v of values) enc.value(v);
    const bytes = enc.bytes.slice(0, enc.length);
    const dec = new SplitDecoder(bytes, 0, bytes.length, refs);
    const out: unknown[] = [];
    while (!dec.done) out.push(dec.value());
    return out;
}

describe('split codec', () => {
    it('decodes repeated, non-ASCII and long strings exactly, record after record', () => {
        const long = 'x'.repeat(200);
        const values = ['vb', 'vb', 'ib', 'caf\u00e9', 'caf\u00e9', '\u{1F600}', long, { diffuse: 1 }, { diffuse: 2 }];
        for (let round = 0; round < 3; round++) expect(roundTrip(values)).toEqual(values);
    });

    it('names the nested position of a value that cannot cross, and only then', () => {
        const enc = new SplitEncoder(noRefs);
        expect(() => enc.value({ light: { colors: [1, { r: () => 0 }] } }, 'setLight(arg 1)'))
            .toThrow(/setLight\(arg 1\)\.light\.colors\[1\]\.r is a function/);
        enc.reset();
        expect(() => enc.value([0, 1, () => 0], 'arr')).toThrow(/arr\[2\] is a function/);
    });

    it('encodes a repeated object to the same bytes, keys in insertion order', () => {
        const light = { type: 1, diffuse: { r: 1, g: 0.5, b: 0, a: 1 }, range: 100.25, name: 'k' };
        const enc = new SplitEncoder(noRefs);
        enc.value(light);
        const first = enc.bytes.slice(0, enc.length);
        enc.reset();
        enc.value({ ...light });
        expect(enc.bytes.slice(0, enc.length)).toEqual(first);
        const out = new SplitDecoder(first, 0, first.length, noRefs).value() as Record<string, unknown>;
        expect(Object.keys(out)).toEqual(['type', 'diffuse', 'range', 'name']);
        expect(out).toEqual(light);
    });

    it('round-trips scalars, strings and nested plain data', () => {
        const values = [undefined, null, true, false, 0, -1, 0xffffffff, 0x80000000, -0x80000000, 1.5, NaN,
            -0, 2 ** 40, '', 'SetRenderState', [1, [2, 'x']], { a: 1, b: { c: [true, null] } }];
        const out = roundTrip(values);
        expect(out.length).toBe(values.length);
        expect(out[6]).toBe(0xffffffff);
        expect(out[8]).toBe(-0x80000000);
        expect(Number.isNaN(out[10] as number)).toBe(true);
        expect(out[12]).toBe(2 ** 40);
        expect(out.slice(13)).toEqual(values.slice(13));
    });

    it('copies typed arrays at encode time, keeping their kind', () => {
        const guest = new Uint8Array(64);
        guest.set([1, 2, 3, 4, 5, 6, 7, 8], 16);
        const view = guest.subarray(16, 24);
        const f32 = new Float32Array([0.5, -2]);
        const enc = new SplitEncoder(noRefs);
        enc.value(view);
        enc.value(f32);
        guest.fill(0xee);                  // the guest reuses the buffer after the call
        f32[0] = 99;
        const bytes = enc.bytes.slice(0, enc.length);
        const dec = new SplitDecoder(bytes, 0, bytes.length, noRefs);
        const a = dec.value() as Uint8Array;
        const b = dec.value() as Float32Array;
        expect(a).toBeInstanceOf(Uint8Array);
        expect(Array.from(a)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
        expect(b).toBeInstanceOf(Float32Array);
        expect(Array.from(b)).toEqual([0.5, -2]);
    });

    it('refuses a class instance no recorded call created', () => {
        class Device { x = 1; }
        const enc = new SplitEncoder(noRefs);
        expect(() => enc.value(new Device(), 'setThing(arg 0)')).toThrow(/Device instance/);
    });

    it('refuses a view the size of guest memory', () => {
        const huge = { byteLength: SPLIT_MAX_TYPED_BYTES + 1 };
        const fake = Object.assign(new Uint8Array(1), {});
        Object.defineProperty(fake, 'byteLength', { get: () => huge.byteLength });
        const enc = new SplitEncoder(noRefs);
        expect(() => enc.value(fake, 'setViewport(arg 1)')).toThrow(/guest memory/);
    });

    it('carries an object both sides created as a reference to the twin', () => {
        const front = { id: 'front block' };
        const twin = { id: 'twin block' };
        const refs: SplitRefTable = {
            idOf: (o) => (o === front ? 7 : undefined),
            twinOf: (id) => (id === 7 ? twin : undefined),
        };
        expect(roundTrip([front], refs)[0]).toBe(twin);
    });

    it('refuses functions', () => {
        const enc = new SplitEncoder(noRefs);
        expect(() => enc.value(() => 0, 'cb')).toThrow(/function/);
    });
});

describe('split codec: tail', () => {
    it('a large last typed array leaves as a tail that decodes like an inline copy', () => {
        const ctors = [Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array, Float32Array,
            Float64Array, Uint8ClampedArray];
        for (const C of ctors) {
            const src = new C(512);
            for (let i = 0; i < src.length; i++) src[i] = (i * 7) & 0x7f;
            const inline = new SplitEncoder(noRefs);
            inline.value(9);
            inline.value(src);
            const split = new SplitEncoder(noRefs);
            split.value(9);
            split.value(src, 'arg', true);
            const tail = split.tail!;
            expect(tail.length).toBe(src.byteLength);
            expect(tail.buffer).toBe(src.buffer);
            const joined = new Uint8Array(split.length + tail.length);
            joined.set(split.bytes.subarray(0, split.length));
            joined.set(tail, split.length);
            expect([...joined]).toEqual([...inline.bytes.subarray(0, inline.length)]);
            const dec = new SplitDecoder(joined, 0, joined.length, noRefs);
            expect(dec.value()).toBe(9);
            const out = dec.value() as InstanceType<typeof C>;
            expect(out).toBeInstanceOf(C);
            expect([...out]).toEqual([...src]);
            split.reset();
            expect(split.tail).toBeNull();
        }
    });

    it('a small last typed array stays inline', () => {
        const enc = new SplitEncoder(noRefs);
        enc.value(new Uint8Array(64), 'arg', true);
        expect(enc.tail).toBeNull();
        expect(enc.length).toBe(1 + 1 + 4 + 64);
    });
});
