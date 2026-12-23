import {expect, test} from 'bun:test';
import {System} from '../../src/worker/core/system';
import {Mem} from '../../src/worker/core/memory/mem-accessor';
import {GDIContext} from '../../src/worker/modules/gdi32/context';
import {createPaintingExports} from '../../src/worker/modules/gdi32/painting';
import {preserveMemBinding} from './helpers/scoped-process-state';

preserveMemBinding();

test('SetDIBits copies the supplied scanlines into the bitmap at the Win32 offset', () => {
    const system = System.getInstance();
    const previous = system.gdiContext;
    const bitmap = system.resourceProvider.registerUserObject({type: 'BITMAP', name: 0, width: 1, height: 4,
        pixels: new Uint8Array(16), loading: false});
    const gdi = new GDIContext();
    system.gdiContext = gdi;
    const imageData = Object.getOwnPropertyDescriptor(globalThis, 'ImageData');
    Object.defineProperty(globalThis, 'ImageData', {configurable: true, value: class {
        constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {}
    }});
    try {
        const mem = new Uint8Array(0x10000);
        const view = new DataView(mem.buffer);
        Mem.bind(() => mem);
        const out = new Uint8Array(16);
        const dc = 0x20000;
        gdi.createBitmapDC = () => dc;
        gdi.contexts.set(dc, {
            canvas: {width: 1, height: 4},
            putImageData(image: ImageData, x: number, y: number, ox: number, oy: number, w: number, h: number) {
                expect([x, ox, w, h]).toEqual([0, 0, 1, 2]);
                out.set(image.data.subarray(oy * 4, (oy + h) * 4), (y + oy) * 4);
            },
        } as unknown as OffscreenCanvasRenderingContext2D);
        const api = createPaintingExports();
        const bmi = 0x200, bits = 0x300;
        view.setUint32(bmi, 40, true);
        view.setInt32(bmi + 4, 1, true);
        view.setUint16(bmi + 12, 1, true);
        view.setUint16(bmi + 14, 32, true);
        mem.set([17, 0, 0, 0, 18, 0, 0, 0], bits);
        for (const [height, colors] of [[4, [0, 18, 17, 0]], [-4, [0, 17, 18, 0]]] as const) {
            out.fill(0);
            view.setInt32(bmi + 8, height, true);
            expect(api.SetDIBits!({} as never, mem, [0, bitmap, 1, 2, bits, bmi, 0])).toBe(2);
            expect([out[2], out[6], out[10], out[14]]).toEqual(colors);
        }
        expect(api.GetObjectType!({} as never, mem, [bitmap])).toBe(7);
        expect(api.GetObjectType!({} as never, mem, [dc])).toBe(10);
        expect(api.GetObjectType!({} as never, mem, [0x80000007])).toBe(1);
        expect(api.GetObjectType!({} as never, mem, [0x270000])).toBe(0);
        const logicalSize = 0x900;
        expect(api.GetBitmapDimensionEx!({} as never, mem, [bitmap, logicalSize])).toBe(1);
        expect(view.getUint32(logicalSize, true)).toBe(0);
        expect(api.SetBitmapDimensionEx!({} as never, mem, [bitmap, 350, 500, logicalSize])).toBe(1);
        expect(view.getUint32(logicalSize, true)).toBe(0);
        expect(api.GetBitmapDimensionEx!({} as never, mem, [bitmap, logicalSize])).toBe(1);
        expect(view.getUint32(logicalSize, true)).toBe(350);
        expect(view.getUint32(logicalSize + 4, true)).toBe(500);
        const before = out.slice();
        expect(api.SetDIBits!({} as never, mem, [0, bitmap, 0, 2, mem.length - 4, bmi, 0])).toBe(0);
        expect(out).toEqual(before);
    } finally {
        if (imageData) Object.defineProperty(globalThis, 'ImageData', imageData);
        else Reflect.deleteProperty(globalThis, 'ImageData');
        system.resourceProvider.unregisterUserObject(bitmap);
        system.gdiContext = previous;
    }
});
