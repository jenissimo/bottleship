import { expect, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";

// An x87 comparison read back through the status word (fnstsw ax) and the flags (test ah / sahf)
// branches as the hardware would, for every outcome: less, greater, equal and unordered.
const pc = 0x20000;
const stack = 0x54000;
const src = 0x30000;
const dst = 0x31000;

const compares: Array<[string, number[]]> = [
    // fld qword [ecx]; fcomp qword [ecx+8]
    ["fcomp m64", [0xdd, 0x01, 0xdc, 0x59, 0x08]],
    // fld qword [ecx]; fcom qword [ecx+8]
    ["fcom m64", [0xdd, 0x01, 0xdc, 0x51, 0x08]],
    // fld qword [ecx+8]; fld qword [ecx]; fucompp
    ["fucompp", [0xdd, 0x41, 0x08, 0xdd, 0x01, 0xda, 0xe9]],
];

const SAHF = [0x9e];
const tests: Array<[number[], number]> = [
    [[0xf6, 0xc4, 0x05], 0x7a], [[0xf6, 0xc4, 0x05], 0x7b],
    [[0xf6, 0xc4, 0x41], 0x75], [[0xf6, 0xc4, 0x41], 0x74],
    [[0xf6, 0xc4, 0x44], 0x7a], [[0xf6, 0xc4, 0x44], 0x7b],
    [[0xf6, 0xc4, 0x01], 0x75], [[0xf6, 0xc4, 0x40], 0x74], [[0xf6, 0xc4, 0x04], 0x75],
    [SAHF, 0x72], [SAHF, 0x73], [SAHF, 0x74], [SAHF, 0x75], [SAHF, 0x76], [SAHF, 0x77], [SAHF, 0x7a], [SAHF, 0x7b],
];

const pairs: Array<[number, number]> = [
    [1, 2], [2, 1], [1.5, 1.5], [-0, 0], [NaN, 1], [1, NaN], [Infinity, 1], [-Infinity, -1e308],
];

/** C0, C2 and C3 as they land in AH after comparing `a` with `b`. */
function conditionBits(a: number, b: number): number {
    if (Number.isNaN(a) || Number.isNaN(b)) return 0x45;
    if (a < b) return 0x01;
    if (a > b) return 0x00;
    return 0x40;
}

function taken(testBytes: number[], jcc: number, ah: number): boolean {
    let cf = false, zf: boolean, pf: boolean;
    if (testBytes === SAHF) {
        cf = (ah & 1) !== 0;
        pf = (ah & 4) !== 0;
        zf = (ah & 0x40) !== 0;
    } else {
        const r = ah & testBytes[2];
        zf = r === 0;
        let bits = 0;
        for (let x = r; x; x &= x - 1) bits++;
        pf = bits % 2 === 0;
    }
    switch (jcc) {
        case 0x72: return cf;
        case 0x73: return !cf;
        case 0x74: return zf;
        case 0x75: return !zf;
        case 0x76: return cf || zf;
        case 0x77: return !cf && !zf;
        case 0x7a: return pf;
        default: return !pf;
    }
}

const hex = (b: number[]) => b.map((x) => x.toString(16).padStart(2, "0")).join(" ");

for (const [compilerFile, flat] of [["wwt_abi11.wasm", true], ["wwt_wasm.wasm", false]] as const) {
    for (const [form, compare] of compares) {
        for (const [testBytes, jcc] of tests) {
            const name = `${testBytes === SAHF ? "sahf" : `test ah, ${testBytes[2].toString(16)}`}; j${jcc.toString(16)}`;
            test(`${compilerFile}: ${form}; fnstsw ax; ${name} branches on the comparison`, async () => {
                const dir = process.env.WWT_PROVIDER_DIR;
                const bytes = await Bun.file(dir ? `${dir}/${compilerFile}` : new URL(`../../public/wwt-provider/${compilerFile}`, import.meta.url)).arrayBuffer();
                const machine = new BottleShipMachine(await WwtCompiler.fromBytes(bytes, flat), 4 << 20);
                await machine.init();
                const code = [...compare, 0xdf, 0xe0, ...testBytes, jcc, 0x07,
                    0xc7, 0x02, 0x01, 0, 0, 0, 0xc3, 0xc7, 0x02, 0x02, 0, 0, 0, 0xc3];
                const view = new DataView(machine.memory.buffer);
                new Uint8Array(machine.memory.buffer).set(code, pc);
                const A = machine.abi.cpu;
                const got: string[] = [];
                const want: string[] = [];
                for (const [a, b] of pairs) {
                    const cpu = machine.newCpu();
                    view.setFloat64(src, a, true);
                    view.setFloat64(src + 8, b, true);
                    view.setUint32(dst, 0, true);
                    view.setUint32(cpu + A.PREEMPT_AT, 0x70000000, true);
                    view.setUint32(cpu + A.GPR + 4, src, true);
                    view.setUint32(cpu + A.GPR + 8, dst, true);
                    view.setUint32(cpu + A.GPR + 16, stack, true);
                    view.setUint32(stack, machine.stopAddress, true);
                    expect(machine.run(cpu, pc)).toBe(machine.stopAddress);
                    got.push(`${a} vs ${b}: ${view.getUint32(dst, true)}`);
                    want.push(`${a} vs ${b}: ${taken(testBytes, jcc, conditionBits(a, b)) ? 2 : 1}`);
                }
                expect(got, hex(code)).toEqual(want);
            });
        }
    }
}
