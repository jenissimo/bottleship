import { afterEach, expect, test } from 'bun:test';
import { paintChildControls, restoreClientUnderStampedControls, type ControlDamage } from '../../src/worker/modules/user32/controls';
import { windows, type WindowInfo } from '../../src/worker/modules/user32/shared-state';
import { GDIContext } from '../../src/worker/modules/gdi32/context';

const WS_CHILD = 0x40000000;
const SS_BLACKRECT = 4;
const SS_BLACKFRAME = 7;

function add(handle: number, parent: WindowInfo | undefined, x: number, y: number,
    width: number, height: number, style?: number): WindowInfo {
    const win: WindowInfo = {
        handle, parent: parent?.handle, children: [], title: '', visible: true, wndProc: 1,
        x, y, width, height, style: (parent ? WS_CHILD : 0) | (style ?? 0),
        isSystemControl: style !== undefined, systemControlClass: style === undefined ? undefined : 'Static',
    };
    windows.set(handle, win);
    parent?.children.push(handle);
    return win;
}

const ROOT = 0x3a101, HOST = ROOT + 1, PAGE = ROOT + 2, FRONT = ROOT + 3;
afterEach(() => {
    for (const hwnd of [ROOT, HOST, PAGE, FRONT]) windows.delete(hwnd);
});

// Evaluate the actual Canvas clip and backing restore independently at every pixel
// of the control. A correct final colour alone would hide writes through a hole.
class RectPath {
    rects: ControlDamage[] = [];
    rect(x: number, y: number, w: number, h: number) { this.rects.push({ x, y, w, h }); }
}

function raster(page: ControlDamage, mode: 'visible' | 'hidden' | 'control' = 'visible',
    damage?: ControlDamage, frame = false) {
    const parent = add(ROOT, undefined, 10, 20, 30, 25);
    parent.guestCustomPaint = true;
    if (damage) add(FRONT, parent, 3, 3, 3, 3);
    const host = add(HOST, parent, 2, 3, 8, 6, frame ? SS_BLACKFRAME : SS_BLACKRECT);
    const child = add(PAGE, host, page.x, page.y, page.w, page.h, mode === 'control' ? SS_BLACKRECT : undefined);
    child.visible = mode !== 'hidden';

    const pixels = Array.from({ length: 48 }, (_, i) => i);
    const inRect = (i: number, r: ControlDamage) => {
        const x = i % 8 + 12, y = Math.floor(i / 8) + 23;
        return x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
    };
    const restored = new Set<number>(), stamped = new Set<number>();
    let clip = pixels, path = new RectPath();
    const stack: number[][] = [];
    const ctx = {
        save() { stack.push(clip); },
        restore() { clip = stack.pop()!; },
        beginPath() { path = new RectPath(); },
        rect(x: number, y: number, w: number, h: number) { path.rect(x, y, w, h); },
        clip(p = path) { clip = clip.filter(i => p.rects.some(r => inRect(i, r))); },
        fillRect(x: number, y: number, w: number, h: number) {
            for (const i of clip) if (inRect(i, { x, y, w, h })) stamped.add(i);
        },
    };
    const gdi = {
        getDC: () => ctx, setOverlayDirty: () => {},
        restoreWindowClientRect(hwnd: number, x: number, y: number, w: number, h: number) {
            expect(hwnd).toBe(ROOT);
            for (const i of pixels) if (inRect(i, { x, y, w, h })) restored.add(i);
            return true;
        },
    } as unknown as GDIContext;
    const scope = new Map([[HOST, damage ?? null]]);
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'Path2D');
    try {
        Object.defineProperty(globalThis, 'Path2D', { configurable: true, value: RectPath });
        restoreClientUnderStampedControls(parent, gdi, scope);
        paintChildControls(ROOT, 1, gdi, scope);
    } finally {
        if (saved) Object.defineProperty(globalThis, 'Path2D', saved);
        else Reflect.deleteProperty(globalThis, 'Path2D');
    }
    expect(stack).toHaveLength(0);
    const mask = (s: Set<number>) => pixels.map(i => s.has(i) ? '#' : '.').join('').match(/.{8}/g);
    return { restored: mask(restored), stamped: mask(stamped) };
}

test('a static frame must not restore its parent over an oversized child page', () => {
    const none = Array(6).fill('........');
    expect(raster({ x: -1, y: -2, w: 11, h: 10 }, 'visible', undefined, true))
        .toEqual({ restored: none, stamped: none });
});

test('both restore and stamp preserve the visible part of a nested window', () => {
    const edges = ['########', '##....##', '##....##', '##....##', '##....##', '########'];
    expect(raster({ x: 2, y: 1, w: 4, h: 4 })).toEqual({ restored: edges, stamped: edges });
});

test.each(['hidden', 'control'] as const)('%s children leave the host repaint intact', mode => {
    const all = Array(6).fill('########');
    expect(raster({ x: 1, y: 0, w: 6, h: 5 }, mode)).toEqual({ restored: all, stamped: all });
});

test('damage intersects the complement of overlapping sibling and page holes', () => {
    const left = ['........', '......#.', '......#.', '.##...#.', '.######.', '........'];
    expect(raster({ x: 3, y: 1, w: 3, h: 3 }, 'visible', { x: 13, y: 24, w: 6, h: 4 }))
        .toEqual({ restored: left, stamped: left });
});

test.each([false, true])('backfill a transparent gap under a child only when allowed (%s)', behind => {
    const pixels = ['old', 'old', 'page', '', 'old', 'old'];
    const stack: [number[], string][] = [];
    let active = pixels.map((_, x) => x), path = new RectPath();
    const overlay = {
        globalCompositeOperation: 'source-over',
        save() { stack.push([active, this.globalCompositeOperation]); },
        restore() { [active, this.globalCompositeOperation] = stack.pop()!; },
        beginPath() { path = new RectPath(); },
        rect(x: number, y: number, w: number, h: number) { path.rect(x, y, w, h); },
        clip(p = path) { active = active.filter(x => p.rects.some(r => x >= r.x && x < r.x + r.w)); },
        drawImage() {
            for (const x of active) {
                if (this.globalCompositeOperation === 'source-over' || !pixels[x]) pixels[x] = 'parent';
            }
        },
    };
    const state = { windowBlit: { absX: 0, absY: 0, width: 6, height: 1 }, dirty: true };
    const gdi = {
        hdcStates: new Map([[1, state]]), contexts: new Map([[1, { canvas: {} }]]),
        overlayCtx: overlay, setOverlayDirty() {},
    } as unknown as GDIContext;
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'Path2D');
    try {
        Object.defineProperty(globalThis, 'Path2D', { configurable: true, value: RectPath });
        expect(GDIContext.prototype.flushWindowMemoryDCToOverlay.call(gdi, 1,
            [{ x: 2, y: 0, w: 2, h: 1 }], undefined, { x: 1, y: 0, w: 4, h: 1 }, behind)).toBe(true);
    } finally {
        if (saved) Object.defineProperty(globalThis, 'Path2D', saved);
        else Reflect.deleteProperty(globalThis, 'Path2D');
    }
    expect(pixels).toEqual(['old', 'parent', 'page', behind ? 'parent' : '', 'parent', 'old']);
    expect(overlay.globalCompositeOperation).toBe('source-over');
    expect(stack).toHaveLength(0);
});
