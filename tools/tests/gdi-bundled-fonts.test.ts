import { afterEach, beforeEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { GDIContext } from '../../src/worker/modules/gdi32/context';
import { BUNDLED_FACES, bundledFontsReady, loadBundledFonts, resetBundledFontsForTests } from '../../src/worker/modules/gdi32/bundled-fonts';
import { canvasFontFamily, resolveWindowsFontName } from '../../src/worker/modules/gdi32/font-map';
import { isInstalledFontName, parseSfntFace, registeredFontFamilies, runtimeFontCount } from '../../src/worker/modules/gdi32/font-resource';
import { measureWholeTextCached } from '../../src/worker/modules/gdi32/text-extent-cache';
import { WINE_ADVANCES } from './fixtures/wine-font-advances';

const originalFontFace = globalThis.FontFace;
const originalSelf = globalThis.self;
let requested: { family: string; source: string; weight?: string; style?: string }[];
let added: unknown[];
let load: (source: string) => Promise<void>;

beforeEach(() => {
    requested = [];
    added = [];
    load = async () => {};
    resetBundledFontsForTests();
    globalThis.FontFace = class {
        constructor(family: string, private readonly source: string, descriptors: FontFaceDescriptors) {
            requested.push({ family, source, weight: descriptors.weight, style: descriptors.style });
        }
        async load() { await load(this.source); return this; }
    } as unknown as typeof FontFace;
    globalThis.self = { location: { href: 'https://host.example/engine/assets/worker.js' }, fonts: { add: (face: unknown) => added.push(face) } } as never;
});

afterEach(() => {
    resetBundledFontsForTests();
    globalThis.FontFace = originalFontFace;
    globalThis.self = originalSelf;
});

const bytesOf = (file: string) => new Uint8Array(readFileSync(new URL(`../../public/fonts/${file}`, import.meta.url)));

function advances(file: string, text: string): number[] {
    const bytes = bytesOf(file);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tables = new Map<string, number>();
    for (let i = 0; i < view.getUint16(4); i++) {
        const at = 12 + i * 16;
        tables.set(String.fromCharCode(...bytes.subarray(at, at + 4)), view.getUint32(at + 8));
    }
    const cmap = tables.get('cmap')!;
    let sub = 0;
    for (let i = 0; i < view.getUint16(cmap + 2); i++) {
        const at = cmap + 4 + i * 8;
        if (view.getUint16(at) === 3 && view.getUint16(at + 2) === 1) sub = cmap + view.getUint32(at + 4);
    }
    const segments = view.getUint16(sub + 6) / 2;
    const glyph = (code: number): number => {
        for (let i = 0; i < segments; i++) {
            const end = sub + 14 + i * 2, start = end + 2 + segments * 2;
            if (code > view.getUint16(end)) continue;
            const first = view.getUint16(start), delta = view.getUint16(start + segments * 2), range = start + segments * 4;
            const offset = view.getUint16(range);
            if (code < first) return 0;
            return offset ? view.getUint16(range + offset + (code - first) * 2) : (code + delta) & 0xffff;
        }
        return 0;
    };
    const count = view.getUint16(tables.get('hhea')! + 34), hmtx = tables.get('hmtx')!;
    return [...text].map(c => view.getUint16(hmtx + Math.min(glyph(c.charCodeAt(0)), count - 1) * 4));
}

test('classic Windows faces select the family with matching widths, pitch and serifs', () => {
    const family = (name: string) => canvasFontFamily(resolveWindowsFontName(name));
    expect(family('Times New Roman')).toBe('"Liberation Serif", serif');
    expect(family('times')).toBe('"Liberation Serif", serif');
    expect(family('Arial')).toBe('"Liberation Sans", sans-serif');
    expect(family('MS Sans Serif')).toBe('"Liberation Sans", sans-serif');
    expect(family('MS Shell Dlg')).toBe('"Microsoft Sans Serif", "Liberation Sans", sans-serif');
    expect(family('Courier New')).toBe('"Liberation Mono", monospace');
    expect(family('Courier')).toBe('"Liberation Mono", monospace');
    const gdi = new GDIContext();
    expect(gdi.objects.get(gdi.createFont(-21, 0, 700, true, 'Times New Roman'))?.data)
        .toBe('italic bold 21px "Liberation Serif", serif');
});

test('every bundled face is registered once, next to the engine and outside the guest state', async () => {
    expect(await loadBundledFonts()).toBe(12);
    expect(await loadBundledFonts()).toBe(12);
    expect(added).toHaveLength(12);
    expect(requested).toHaveLength(12);
    expect(requested).toContainEqual({ family: 'Liberation Serif', weight: '700', style: 'italic',
        source: 'local("Times New Roman Bold Italic"), url("https://host.example/fonts/LiberationSerif-BoldItalic.ttf")' });
    for (const face of BUNDLED_FACES) {
        const parsed = parseSfntFace(bytesOf(face.file))!;
        expect([parsed.family, parsed.weight, parsed.italic]).toEqual([face.family, Number(face.weight), face.style === 'italic']);
    }
    expect(isInstalledFontName('Liberation Serif')).toBe(false);
    expect(registeredFontFamilies()).toEqual([]);
    expect(runtimeFontCount()).toBe(0);
});

test('widths measured before a face arrives are measured again', async () => {
    let width = 7;
    const measurer = { font: '20px "Liberation Serif", serif', measureText: () => ({ width, actualBoundingBoxLeft: 0, actualBoundingBoxRight: width }) };
    expect(measureWholeTextCached(measurer, "A")?.width).toBe(7);
    width = 14;
    expect(measureWholeTextCached(measurer, "A")?.width).toBe(7);
    await loadBundledFonts();
    expect(measureWholeTextCached(measurer, "A")?.width).toBe(14);
});

test('a missing or slow font file never blocks the game', async () => {
    load = async source => { if (source.includes('LiberationMono')) throw new Error('404'); };
    expect(await loadBundledFonts()).toBe(8);
    resetBundledFontsForTests();
    let release!: () => void;
    load = () => new Promise(resolve => { release = resolve; });
    await bundledFontsReady(1);
    const pending = loadBundledFonts();
    expect(added).toHaveLength(8);
    release();
    void pending;
    resetBundledFontsForTests();
    globalThis.FontFace = undefined as never;
    expect(await loadBundledFonts()).toBe(0);
});

test('bundled advances equal what Wine reports for the same requested faces', () => {
    for (const { file, em, text, widths } of WINE_ADVANCES) {
        expect(advances(file, text).map(units => Math.floor((Math.round(units * em * 64 / 2048) + 32) / 64))).toEqual(widths);
    }
});
