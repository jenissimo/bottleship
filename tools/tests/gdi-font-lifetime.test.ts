import { expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { GDIContext } from "../../src/worker/modules/gdi32/context";
import { RasterCanvas, useRasterCanvas } from "./helpers/raster-canvas";

useRasterCanvas();

for (const other of ["Arial", "Verdana"]) {
    test(`deleting a second ${other} font preserves the first Arial font for drawing`, () => {
        const previous = (System as any).instance;
        const gdi = new GDIContext();
        (System as any).instance = { gdiContext: gdi, resourceProvider: { getUserObject: () => null } };
        try {
            const dc = gdi.createDC(new RasterCanvas(64, 32) as never);
            const first = gdi.createFont(-10, 0, 400, false, "Arial");
            const stock = gdi.selectObject(dc, first);
            const measured = gdi.getMeasureContext(dc)!.font;
            gdi.selectObject(dc, stock);
            const second = gdi.createFont(-10, 0, 400, false, other);
            expect(gdi.deleteObject(second)).toBe(true);
            expect(gdi.selectObject(dc, first) >>> 0).toBe(stock >>> 0);
            expect(gdi.getMeasureContext(dc)!.font).toBe(measured);
            expect(first).not.toBe(second);
            expect(gdi.selectObject(dc, stock)).toBe(first);
            expect(gdi.deleteObject(first)).toBe(true);
            expect(gdi.objects.has(first) || gdi.objects.has(second)).toBe(false);
        } finally {
            (System as any).instance = previous;
        }
    });
}
