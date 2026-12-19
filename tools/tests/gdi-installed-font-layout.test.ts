import { afterEach, beforeEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { System } from '../../src/worker/core/system';
import { Mem } from '../../src/worker/core/memory/mem-accessor';
import { GDIContext } from '../../src/worker/modules/gdi32/context';
import { createPaintingExports } from '../../src/worker/modules/gdi32/painting';
import { extTextOut } from '../../src/worker/modules/gdi32/ext-text-out';
import { parseSfntAdvances, resetFontResources } from '../../src/worker/modules/gdi32/font-resource';
import { parseSfntCoverage } from '../../src/worker/modules/gdi32/sfnt-coverage.mjs';
import { invalidateTextExtentCache } from '../../src/worker/modules/gdi32/text-extent-cache';

const font = new Uint8Array(readFileSync(new URL('../../public/fonts/LiberationSans-Regular.ttf', import.meta.url)));
const system = System.getInstance();
const saved = { gdi: system.gdiContext, process: system.process, FontFace: globalThis.FontFace, self: globalThis.self };
const api = createPaintingExports();
let memory: Uint8Array;
let gdi: GDIContext;
let draws: Array<{ text: string; x: number; y: number }>;
const view = () => new DataView(memory.buffer);
const call = (name: string, args: number[]) => api[name](null as never, memory, args);
const glyphs = parseSfntCoverage(font)!.glyphs, { upm, advances } = parseSfntAdvances(font)!;
const hmtx = (ch: string) => advances[Math.min(glyphs[ch.charCodeAt(0)]!, advances.length - 1)]! * 20 / upm;
const browserWidth = (text: string) => [...text].reduce((sum, ch) => sum + ('äöüÄÖÜ'.includes(ch) ? 5 : hmtx(ch)), 0);
const gdiWidth = (text: string) => [...text].reduce((sum, ch) => sum + hmtx(ch), 0);

function canvas() {
    const context: any = {
        canvas: { width: 64, height: 64 }, font: '20px "Liberation Sans"', textBaseline: 'top', textAlign: 'left', fillStyle: '#fff',
        measureText(text: string) {
            const top = this.textBaseline === 'top';
            return { width: browserWidth(text), fontBoundingBoxAscent: top ? 4 : 18.1, fontBoundingBoxDescent: top ? 16.6 : 2.5,
                actualBoundingBoxLeft: 0, actualBoundingBoxRight: browserWidth(text) };
        },
        fillText(text: string, x: number, y: number) { draws.push({ text, x, y }); },
        fillRect() { return undefined; }, save() { return undefined; }, restore() { return undefined; },
    };
    return context;
}

function selectFace(face: string) {
    gdi.objects.set(10, { type: 'FONT', handle: 10, faceName: face, data: '20px "Liberation Sans"', fontSize: 20 } as never);
    gdi.contexts.set(1, canvas());
    gdi.hdcStates.set(1, { hFont: 10, font: '20px "Liberation Sans"', appliedFont: '', fontSize: 20, fontQuality: 0, textEscapement: 0,
        textAlign: 0, bkMode: 1, bkColor: '#000', textColor: '#fff', textColorValue: 0xffffff, hBitmap: 0 } as never);
}

beforeEach(async () => {
    resetFontResources(); invalidateTextExtentCache(); draws = [];
    memory = new Uint8Array(font.length + 65536);
    Mem.bind(() => memory);
    gdi = new GDIContext(); system.gdiContext = gdi;
    system.process = { getCurrentMemory: () => memory } as never;
    globalThis.self = { fonts: { add: () => undefined, delete: () => undefined } } as never;
    globalThis.FontFace = class { async load() { return this; } } as unknown as typeof FontFace;
});
afterEach(() => {
    resetFontResources();
    system.gdiContext = saved.gdi; system.process = saved.process;
    globalThis.FontFace = saved.FontFace; globalThis.self = saved.self;
    Mem.bind(() => saved.process?.getCurrentMemory() ?? new Uint8Array());
});

async function install() {
    memory.set(font, 8192);
    expect(await call('AddFontMemResourceEx', [8192, font.length, 0, 64])).not.toBe(0);
}
function writeWide(at: number, text: string) {
    for (let i = 0; i < text.length; i++) view().setUint16(at + i * 2, text.charCodeAt(i), true);
}
function extent(text: string): number {
    writeWide(0x100, text);
    expect(call('GetTextExtentPoint32W', [1, 0x100, text.length, 0x200])).toBe(1);
    return view().getInt32(0x200, true);
}

test('installed face measures umlauts with its own hmtx advances when the browser disagrees', async () => {
    await install();
    selectFace('Liberation Sans');
    expect(extent('ä')).toBe(11);
    expect(extent('Äpfel Öl Übung ß')).toBe(Math.round(gdiWidth('Äpfel Öl Übung ß')));
    expect(extent('Äpfel Öl Übung ß')).toBeGreaterThan(Math.round(browserWidth('Äpfel Öl Übung ß')) + 20);
    view().setUint32(0x300, 0, true);
    expect(call('GetCharWidth32W', [1, 0xe4, 0xe4, 0x300])).toBe(1);
    expect(view().getUint32(0x300, true)).toBe(11);
});

test('installed face draws each glyph at the corrected advance and its cell top at the requested y', async () => {
    await install();
    selectFace('Liberation Sans');
    writeWide(0x100, 'aäb');
    expect(extTextOut([1, 2, 7, 0, 0, 0x100, 3, 0], true)).toBe(1);
    expect(draws.map(d => d.text)).toEqual(['a', 'ä', 'b']);
    expect(draws[0]!.x).toBeCloseTo(2);
    expect(draws[1]!.x).toBeCloseTo(2 + hmtx('a'));
    expect(draws[2]!.x).toBeCloseTo(2 + hmtx('a') + hmtx('ä'));
    for (const d of draws) expect(d.y).toBeCloseTo(7 + 19 - 14.1);
});

test('a face the guest did not install keeps the browser layout', () => {
    selectFace('Liberation Sans');
    expect(extent('ä')).toBe(5);
    writeWide(0x100, 'aäb');
    expect(extTextOut([1, 2, 7, 0, 0, 0x100, 3, 0], true)).toBe(1);
    expect(draws).toEqual([{ text: 'aäb', x: 2, y: 7 }]);
});

test('corrected advances preserve grapheme clusters and adjacent shaped text', async () => {
    await install();
    selectFace('Liberation Sans');
    const text = 'ä\u0301😀e\u0301office';
    writeWide(0x100, text);
    expect(extTextOut([1, 2, 7, 0, 0, 0x100, text.length, 0], true)).toBe(1);
    expect(draws.map(d => d.text)).toEqual(['ä\u0301', '😀e\u0301office']);
    expect(draws[1]!.x).toBeCloseTo(2 + gdiWidth('ä\u0301'));
});

test('corrected runs keep pair kerning on both sides of a corrected character', async () => {
    await install();
    selectFace('Liberation Sans');
    const ctx = gdi.contexts.get(1)!;
    const measure = ctx.measureText.bind(ctx);
    ctx.measureText = (text: string) => {
        const metrics = measure(text);
        return { ...metrics, width: metrics.width - (text.includes('Tä') ? 2 : 0) - (text.includes('äV') ? 1 : 0) };
    };
    expect(extent('TäV')).toBe(Math.round(gdiWidth('TäV') - 3));
    expect(extTextOut([1, 2, 7, 0, 0, 0x100, 3, 0], true)).toBe(1);
    expect(draws.map(d => d.text)).toEqual(['T', 'ä', 'V']);
    expect(draws[1]!.x).toBeCloseTo(2 + hmtx('T') - 2);
    expect(draws[2]!.x).toBeCloseTo(2 + gdiWidth('Tä') - 3);
    expect(draws[2]!.x + hmtx('V')).toBeCloseTo(2 + gdiWidth('TäV') - 3);
});

test('drawing a long corrected string measures a linear number of code units', async () => {
    await install();
    selectFace('Liberation Sans');
    const ctx = gdi.contexts.get(1)!;
    const measure = ctx.measureText.bind(ctx);
    let units = 0;
    ctx.measureText = (text: string) => { units += text.length; return measure(text); };
    const text = 'ä'.repeat(256);
    writeWide(0x100, text);
    expect(extTextOut([1, 2, 7, 0, 0, 0x100, text.length, 0], true)).toBe(1);
    expect(draws).toHaveLength(text.length);
    expect(units).toBeLessThan(8 * text.length);
});

test('ANSI fit and cumulative widths include installed advances before rounding', async () => {
    await install();
    selectFace('Liberation Sans');
    memory.set([0x61, 0xe4, 0x62, 0], 0x300);
    expect(call('GetTextExtentPoint32A', [1, 0x300, 3, 0x400])).toBe(1);
    const boundary = extent('aä');
    for (const limit of [boundary - 1, boundary]) {
        expect(call('GetTextExtentExPointA', [1, 0x300, 3, limit, 0x410, 0x420, 0x430])).toBe(1);
        expect(view().getInt32(0x430, true)).toBe(view().getInt32(0x400, true));
        expect([0, 1, 2].map(i => view().getInt32(0x420 + 4 * i, true))).toEqual(['a', 'aä', 'aäb'].map(extent));
        expect(view().getInt32(0x410, true)).toBe(limit === boundary ? 2 : 1);
    }
});

test('ANSI extent keeps whole-string shaping when adjacent pairs cannot reproduce it', async () => {
    await install();
    selectFace('Liberation Sans');
    const ctx = gdi.contexts.get(1)!;
    const measure = ctx.measureText.bind(ctx);
    ctx.measureText = text => {
        const metrics = measure(text);
        return { ...metrics, width: metrics.width - (text === 'äffi' ? 2 : 0) };
    };
    memory.set([0xe4, 0x66, 0x66, 0x69], 0x300);
    const total = extent('äffi');
    expect(call('GetTextExtentExPointA', [1, 0x300, 4, total, 0x410, 0x420, 0x430])).toBe(1);
    expect(view().getInt32(0x430, true)).toBe(total);
    expect(view().getInt32(0x42c, true)).toBe(total);
    expect(view().getInt32(0x410, true)).toBe(4);
});
