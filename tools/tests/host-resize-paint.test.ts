import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("host resize republishes retained GDI pixels without sending paint to guest windows", () => {
    const source = readFileSync("src/worker/emulator.worker.ts", "utf8");
    const start = source.indexOf('if (message?.type === "resize")');
    const end = source.indexOf('if (message?.type === "load_pe")', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const resize = source.slice(start, end);
    expect(resize).not.toContain("windowManager.postMessage");
    expect(resize).toContain("hasOverlayContent()");
    expect(resize).toContain("setOverlayDirty(true)");
    expect(resize.indexOf("setOverlayDirty(true)")).toBeLessThan(resize.indexOf("syncOverlayToGuestScreen()"));
});
