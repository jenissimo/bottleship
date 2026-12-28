/** ChangeDisplaySettingsEx answers as Windows does (measured there with CDS_TEST on a 1920x1080 display). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { createSystemExports } from "../../src/worker/modules/user32/system";

const DM = 0x100, CDS_TEST = 2, DISP_CHANGE_SUCCESSFUL = 0, DISP_CHANGE_BADMODE = -2;
const BITS = 0x40000, WIDTH = 0x80000, HEIGHT = 0x100000, FREQUENCY = 0x400000;

const system = System.getInstance(), process = system.process;
let mem: Uint8Array;
beforeAll(() => { mem = new Uint8Array(0x1000); Mem.bind(() => mem); system.process = null as never; });
afterAll(() => { system.process = process; });

function ask(api: "A" | "W", fields: number, width: number, height: number, bits: number, frequency = 0): number {
    const view = new DataView(mem.buffer), at = api === "A" ? { fields: 40, bits: 104 } : { fields: 72, bits: 168 };
    mem.fill(0);
    view.setUint16(at.fields - 4, api === "A" ? 156 : 220, true);
    view.setUint32(DM + at.fields, fields, true);
    [bits, width, height, 0, frequency].forEach((value, i) => view.setUint32(DM + at.bits + 4 * i, value, true));
    const result = createSystemExports()[`ChangeDisplaySettingsEx${api}`]!({ esp: 0x800 } as never, mem, [0, DM, 0, CDS_TEST, 0]);
    return (result as number) | 0;
}

test.each(["A", "W"] as const)("a size or depth of zero is no mode, unless dmFields leaves it out (%s)", (api) => {
    for (const [fields, width, height, bits] of [
        [WIDTH | HEIGHT | BITS, 0, 0, 32], [WIDTH | HEIGHT | BITS, 0, 1080, 32], [WIDTH | HEIGHT | BITS, 1920, 0, 32],
        [WIDTH | HEIGHT | BITS, 1920, 1080, 0], [WIDTH | HEIGHT, 1920, 0, 0], [HEIGHT, 0, 0, 0], [BITS, 0, 0, 0],
    ] as const) expect([fields, width, height, bits, ask(api, fields, width, height, bits)]).toEqual([fields, width, height, bits, DISP_CHANGE_BADMODE]);

    expect(ask(api, WIDTH | HEIGHT | BITS, 640, 480, 32)).toBe(DISP_CHANGE_SUCCESSFUL);
    expect(ask(api, WIDTH | HEIGHT, 640, 480, 0)).toBe(DISP_CHANGE_SUCCESSFUL);
    expect(ask(api, WIDTH | HEIGHT | BITS | FREQUENCY, 640, 480, 32, 0)).toBe(DISP_CHANGE_SUCCESSFUL);
    expect(ask(api, 0, 0, 0, 0)).toBe(DISP_CHANGE_SUCCESSFUL);
});