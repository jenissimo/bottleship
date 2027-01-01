import { afterEach, beforeEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { System } from '../../src/worker/core/system';
import { Mem } from '../../src/worker/core/memory/mem-accessor';
import { ThunkGenerator } from '../../src/worker/core/thunking/thunk-generator';
import type { ThunkImplementation } from '../../src/worker/core/thunking/thunk-dispatcher';
import { coCreateMlang } from '../../src/worker/modules/ole32-mlang-font-link';
import { GDIContext } from '../../src/worker/modules/gdi32/context';
import { createPaintingExports } from '../../src/worker/modules/gdi32/painting';
import { extTextOut } from '../../src/worker/modules/gdi32/ext-text-out';
import { installedFontCoverage, registeredFontFamilies, resetFontResources } from '../../src/worker/modules/gdi32/font-resource';
import { parseSfntCoverage } from '../../src/worker/modules/gdi32/sfnt-coverage.mjs';

const font = new Uint8Array(readFileSync(new URL('../../public/fonts/LiberationSans-Regular.ttf', import.meta.url)));
const coverage = parseSfntCoverage(font)!;
const system = System.getInstance();
const saved = { gdi: system.gdiContext, process: system.process, FontFace: globalThis.FontFace,
    self: globalThis.self, OffscreenCanvas: globalThis.OffscreenCanvas };
const api = createPaintingExports();
let memory: Uint8Array;
let gdi: GDIContext;
let finishLoad: (() => void) | undefined;
let rejectLoad = false;
let waitLoad: Promise<void> | undefined;
const faces = new Set<unknown>();
let uploaded: Uint8Array[];
let draws: Array<{ text: string; x: number; y: number; font: string; width: number; height: number }>;
let bounds: { actualBoundingBoxLeft: number; actualBoundingBoxRight: number; actualBoundingBoxAscent: number; actualBoundingBoxDescent: number; width: number };
const view = () => new DataView(memory.buffer);
const call = (name: string, args: number[]) => api[name](null as never, memory, args);

beforeEach(() => {
    resetFontResources(); faces.clear(); uploaded = []; draws = [];
    rejectLoad = false; waitLoad = undefined; finishLoad = undefined;
    memory = new Uint8Array(font.length + 65536);
    Mem.bind(() => memory);
    gdi = new GDIContext(); system.gdiContext = gdi;
    system.process = { getCurrentMemory: () => memory } as never;
    gdi.objects.set(10, { type: 'FONT', handle: 10, faceName: 'Liberation Sans', data: '16px "Liberation Sans"', fontSize: 16 } as never);
    gdi.hdcStates.set(1, { hFont: 10, font: '16px "Liberation Sans"', fontSize: 16 } as never);
    globalThis.self = { fonts: { add: (f: unknown) => faces.add(f), delete: (f: unknown) => faces.delete(f) } } as never;
    globalThis.FontFace = class {
        constructor(_family: string, bytes: ArrayBuffer) { uploaded.push(new Uint8Array(bytes)); }
        async load() { if (waitLoad) await waitLoad; if (rejectLoad) throw Error('font rejected'); return this; }
    } as unknown as typeof FontFace;
    bounds = { actualBoundingBoxLeft: 1.25, actualBoundingBoxRight: 2.25,
        actualBoundingBoxAscent: 2.25, actualBoundingBoxDescent: 1.25, width: 4.5 };
    globalThis.OffscreenCanvas = class {
        constructor(public width: number, public height: number) {}
        getContext() {
            const canvas = this;
            return { canvas, clearRect: () => {}, font: '', textBaseline: '', textAlign: '', fillStyle: '',
                measureText: () => bounds,
                fillText(text: string, x: number, y: number) {
                    draws.push({ text, x, y, font: this.font, width: canvas.width, height: canvas.height });
                },
                getImageData: () => ({ data: Uint8ClampedArray.from(
                    { length: canvas.width * canvas.height * 4 }, (_, i) => i % 4 === 3 ? 255 : 0) }),
            };
        }
    } as unknown as typeof OffscreenCanvas;
});
afterEach(() => {
    resetFontResources();
    system.gdiContext = saved.gdi; system.process = saved.process;
    globalThis.FontFace = saved.FontFace; globalThis.self = saved.self; globalThis.OffscreenCanvas = saved.OffscreenCanvas;
    Mem.bind(() => saved.process?.getCurrentMemory() ?? new Uint8Array());
});
async function install() {
    memory.set(font, 8192);
    const handle = await call('AddFontMemResourceEx', [8192, font.length, 0, 64]);
    expect(typeof handle).toBe('number'); expect(handle).not.toBe(0);
    return handle as number;
}

test('painting export assembly registers the four font APIs', () => {
    for (const name of ['AddFontMemResourceEx', 'RemoveFontMemResourceEx', 'GetTextFaceW', 'GetFontUnicodeRanges'])
        expect(typeof api[name]).toBe('function');
});
test('memory font owns input and writes count through the fresh memory after await', async () => {
    memory.set(font, 8192);
    waitLoad = new Promise<void>(resolve => { finishLoad = resolve; });
    const pending = call('AddFontMemResourceEx', [8192, font.length, 0, 64]);
    expect(view().getUint32(64, true)).toBe(0); expect(faces.size).toBe(0);
    const old = memory; memory = old.slice(); old.fill(0);
    finishLoad!(); const handle = await pending;
    expect(handle).not.toBe(0); expect(view().getUint32(64, true)).toBe(1);
    expect(uploaded[0][1]).toBe(1); expect(faces.size).toBeGreaterThan(0);
    expect(registeredFontFamilies()).not.toContain('Liberation Sans');
    expect(call('RemoveFontMemResourceEx', [handle as number])).toBe(1);
    expect(call('RemoveFontMemResourceEx', [handle as number])).toBe(0); expect(faces.size).toBe(0);
});
test('load failure and container reset cannot publish a success handle', async () => {
    memory.set(font, 8192); rejectLoad = true;
    expect(await call('AddFontMemResourceEx', [8192, font.length, 0, 64])).toBe(0);
    rejectLoad = false; waitLoad = new Promise<void>(resolve => { finishLoad = resolve; });
    const pending = call('AddFontMemResourceEx', [8192, font.length, 0, 64]);
    resetFontResources(); finishLoad!();
    expect(await pending).toBe(0); expect(faces.size).toBe(0); expect(view().getUint32(64, true)).toBe(0);
});
test('GetTextFaceW includes NUL; truncated and zero-sized outputs follow the W contract', () => {
    expect(call('GetTextFaceW', [1, 0, 0])).toBe(16);
    expect(call('GetTextFaceW', [1, 32, 128])).toBe(16);
    expect(call('GetTextFaceW', [1, 1, 128])).toBe(1); expect(view().getUint16(128, true)).toBe(0);
    expect(call('GetTextFaceW', [1, 2, 128])).toBe(2); expect(view().getUint16(128, true)).toBe(76);
    expect(view().getUint16(130, true)).toBe(0);
    view().setUint16(128, 1234, true);
    expect(call('GetTextFaceW', [1, 0, 128])).toBe(0); expect(view().getUint16(128, true)).toBe(1234);
    expect(call('GetTextFaceW', [999, 32, 128])).toBe(0);
});
test('real selected font coverage drives GLYPHSET query/fill and bounded failure', async () => {
    await install(); expect(installedFontCoverage('Liberation Sans')?.total).toBe(coverage.total);
    const required = 16 + coverage.ranges.length * 4;
    expect(call('GetFontUnicodeRanges', [1, 0])).toBe(required);
    expect(call('GetFontUnicodeRanges', [1, 128])).toBe(required);
    expect(view().getUint32(136, true)).toBe(coverage.total);
    expect(call('GetFontUnicodeRanges', [1, memory.length - 4])).toBe(0);
});

test('font outputs validate the entire range they write', async () => {
    await install();
    memory.fill(0x7b, 128, 192);
    Mem.bind(() => memory, (address, size, perms) =>
        !perms.includes('w') || address + size <= 130 || address >= 192);

    expect(call('GetTextFaceW', [1, 2, 128])).toBe(0);
    expect(call('GetFontUnicodeRanges', [1, 128])).toBe(0);
    expect(memory.slice(128, 192)).toEqual(new Uint8Array(64).fill(0x7b));
    expect(call('GetTextFaceW', [1, 32, 96])).toBe(16);
});

test('MapFont allocates only for a writable output and rolls back failed publication', async () => {
    await install();
    const handlers: Record<string, ThunkImplementation> = {};
    const generator = new ThunkGenerator();
    generator.setBaseAddress(0x1000);
    let next = 0x4000;
    const alloc = (size: number) => { const address = next; next += size; return address; };
    const process = {
        resetGeneration: 0,
        memory: {
            alloc,
            allocSystemBlock: alloc,
            allocAt: () => undefined,
        },
        dispatcher: {
            registerModule: (_module: string, exports: typeof handlers) => Object.assign(handlers, exports),
            applyPendingRegistrations: () => undefined,
        },
        thunkGenerator: generator,
        getCurrentMemory: () => memory,
    };
    expect(coCreateMlang(process as never, '275c23e2-3747-11d0-9fea-00aa003f8646',
        '359f3441-bd4a-11d0-b188-00aa0038c969', 124)).toBe(0);
    const instance = Mem.readUint32(124)!;
    const mapFont = () => handlers.IMLangFontLink_MapFont(null as never, memory, [instance, 1, 1, 10, 128]);
    const handles = [...gdi.objects.keys()];
    const nextHandle = gdi.nextHgdiobj;
    let permittedWrites = 0;
    Mem.bind(() => memory, (address, _size, perms) =>
        address !== 128 || !perms.includes('w') || permittedWrites-- > 0);
    expect(mapFont()).toBe(0x80004003);
    expect(gdi.nextHgdiobj).toBe(nextHandle);
    expect([...gdi.objects.keys()]).toEqual(handles);

    permittedWrites = 1;
    expect(mapFont()).toBe(0x80004003);
    expect([...gdi.objects.keys()]).toEqual(handles);
    expect(Mem.readUint32(128)).toBe(0);

    permittedWrites = 2;
    expect(mapFont()).toBe(0);
    expect(gdi.objects.has(Mem.readUint32(128)!)).toBe(true);
});

test('GetGlyphIndicesW returns installed cmap indices for present characters and marks missing glyphs', async () => {
    await install();
    const src = 0x10000, dst = 0x10010;
    expect(coverage.glyphs[0x41]).not.toBe(0x41);
    const input = [0x41, 0xe4, 0x378, 0xffff];
    input.forEach((unit, i) => view().setUint16(src + i * 2, unit, true));
    memory.fill(0x55, dst - 1, dst + 9);
    expect(call('GetGlyphIndicesW', [1, src, 4, dst, 1])).toBe(4);
    expect(Array.from(new Uint16Array(memory.buffer, dst, 4))).toEqual([coverage.glyphs[0x41], coverage.glyphs[0xe4], 0xffff, 0xffff]);
    expect(memory[dst - 1]).toBe(0x55);
    expect(memory[dst + 8]).toBe(0x55);
    expect(call('GetGlyphIndicesW', [1, src, 4, src, 0])).toBe(4);
    expect(Array.from(new Uint16Array(memory.buffer, src, 4))).toEqual([coverage.glyphs[0x41], coverage.glyphs[0xe4], 0, 0]);
});

test('GetGlyphIndicesW checks the entire range before writing, including unaligned input', () => {
    const src = 0x10001, dst = 0x10011;
    view().setUint16(src, 0x49, true);
    view().setUint16(dst, 0x5555, true);
    for (const args of [[0, src, 1, dst, 1], [1, 0, 1, dst, 1], [1, src, -1, dst, 1],
        [1, memory.length - 1, 1, dst, 1], [1, src, 1, memory.length - 1, 1], [1, src, 1, 0, 1]]) {
        expect(call('GetGlyphIndicesW', args)).toBe(0xffffffff);
        expect(view().getUint16(dst, true)).toBe(0x5555);
    }
    expect(call('GetGlyphIndicesW', [1, src, 1, dst, 1])).toBe(1);
    expect(view().getUint16(dst, true)).toBe(0xffff);
});

test('GetGlyphIndicesW treats unmapped characters as missing when the selected face has no cmap', async () => {
    await install();
    gdi.objects.set(11, { type: 'FONT', handle: 11, faceName: 'Unmapped', data: '16px Unmapped', fontSize: 16 } as never);
    gdi.hdcStates.get(1)!.hFont = 11;
    const src = 0x10000, dst = 0x10010;
    view().setUint16(src, 0x41, true);
    view().setUint16(src + 2, 0x378, true);
    for (const flags of [1, 0]) {
        expect(call('GetGlyphIndicesW', [1, src, 2, dst, flags])).toBe(2);
        expect(Array.from(new Uint16Array(memory.buffer, dst, 2))).toEqual(flags ? [0xffff, 0xffff] : [0, 0]);
    }
});

function recordTextOut(): string[] {
    const texts: string[] = [];
    gdi.contexts.set(1, {} as never);
    gdi.textOut = (_hdc, _x, _y, text) => { texts.push(text); return true; };
    return texts;
}

test('ETO_GLYPH_INDEX draws the characters GetGlyphIndicesW converted, through both ExtTextOut entry points', async () => {
    await install();
    const texts = recordTextOut();
    const src = 0x10000, dst = 0x10010;
    [0x41, 0xe4, 0x2019].forEach((unit, i) => view().setUint16(src + i * 2, unit, true));
    expect(call('GetGlyphIndicesW', [1, src, 3, dst, 1])).toBe(3);
    expect(view().getUint16(dst, true)).not.toBe(0x41);
    for (const wide of [true, false]) expect(extTextOut([1, 0, 0, 0x10, 0, dst, 3, 0], wide)).toBe(1);
    expect(texts).toEqual(['A\u00e4\u2019', 'A\u00e4\u2019']);
    view().setUint16(dst, 0xffff, true);
    expect(extTextOut([1, 0, 0, 0x10, 0, dst, 1, 0], true)).toBe(1);
    expect(texts[2]).toBe('\ufffd');
});

test('GetCharacterPlacementA reports the same indices as GetGlyphIndicesW, and outlines accept them', async () => {
    await install();
    const src = 0x10000, results = 0x10020, glyphs = 0x10060, wide = 0x10070, dst = 0x10080;
    memory.set([0x41, 0x62], src);
    view().setUint32(results + 24, glyphs, true);
    view().setUint32(results + 28, 2, true);
    expect(call('GetCharacterPlacementA', [1, src, 2, 0, results, 0])).toBeGreaterThan(0);
    [0x41, 0x62].forEach((unit, i) => view().setUint16(wide + i * 2, unit, true));
    expect(call('GetGlyphIndicesW', [1, wide, 2, dst, 1])).toBe(2);
    const indices = Array.from(new Uint16Array(memory.buffer, dst, 2));
    expect(Array.from(new Uint16Array(memory.buffer, glyphs, 2))).toEqual(indices);
    const outlined: string[] = [];
    const outline = gdi.getGlyphOutline.bind(gdi);
    gdi.getGlyphOutline = (hdc, char, ...rest) => { outlined.push(char); return outline(hdc, char, ...rest); };
    expect(call('GetGlyphOutlineA', [1, indices[1], 0x81, 0, 0, 0, 0])).not.toBe(0xffffffff);
    expect(outlined).toEqual(['b']);
});

test('ETO_GLYPH_INDEX without an installed cmap draws the indices of GetCharacterPlacementA', () => {
    const texts = recordTextOut();
    const src = 0x10000, results = 0x10020, glyphs = 0x10060;
    memory.set([0x4f, 0x6e], src);
    view().setUint32(results + 24, glyphs, true);
    view().setUint32(results + 28, 2, true);
    expect(call('GetCharacterPlacementA', [1, src, 2, 0, results, 0])).toBeGreaterThan(0);
    expect(extTextOut([1, 0, 0, 0x10, 0, glyphs, 2, 0], false)).toBe(1);
    expect(extTextOut([1, 0, 0, 0, 0, src, 2, 0], false)).toBe(1);
    expect(texts).toEqual(['On', 'On']);
    expect(extTextOut([1, 0, 0, 0x10, 0, memory.length - 2, 2, 0], false)).toBe(0);
    expect(texts).toHaveLength(2);
});
