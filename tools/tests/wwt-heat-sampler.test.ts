import { describe, expect, test } from "bun:test";
import { HeatSampler, isIndirectCall } from "../../src/worker/wwt/heat-sampler";

const RUNNING = 0x100, ESP = 0x104, EIP = 0x108, STACK = 0x20000, CODE = 0x30000, LIMIT = 0x40000;

function setup() {
    const memory = new SharedArrayBuffer(0x50000), bytes = new Uint8Array(memory), view = new DataView(memory);
    view.setUint32(RUNNING, 1, true);
    view.setUint32(ESP, STACK, true);
    const directCall = (at: number, to: number) => { bytes[at] = 0xe8; view.setInt32(at + 1, to - at - 5, true); return at + 5; };
    return { bytes, view, directCall, sampler: new HeatSampler({ memory, running: RUNNING, esp: ESP, eip: EIP, guestLimit: LIMIT }) };
}

describe("the sampler of the running function", () => {
    test("names the function of a direct call that has not returned", () => {
        const { view, directCall, sampler } = setup(), ret = directCall(CODE, CODE + 0x100);
        view.setUint32(STACK, ret, true);
        sampler.sample();
        expect([...sampler.called]).toEqual([[CODE + 0x100, 1]]);
        expect([...sampler.edges]).toEqual([[ret + "/" + (CODE + 0x100), 1]]);
    });

    test("takes the target of an indirect call from the CPU state, behind an import stub", () => {
        const { bytes, view, sampler } = setup();
        bytes.set([0xff, 0xd0], CODE);
        view.setUint32(STACK, CODE + 2, true);
        view.setUint32(EIP, CODE + 0x200, true);
        bytes.set([0xff, 0x25], CODE + 0x200);
        view.setUint32(CODE + 0x202, CODE + 0x800, true);
        view.setUint32(CODE + 0x800, CODE + 0x300, true);
        sampler.sample();
        expect([...sampler.called]).toEqual([[CODE + 0x300, 1]]);
    });

    test("names the place after a call that has returned", () => {
        const { view, directCall, sampler } = setup(), ret = directCall(CODE, CODE + 0x100);
        view.setUint32(STACK - 4, ret, true);
        view.setUint32(STACK, 12345, true);
        sampler.sample();
        expect(sampler.called.size).toBe(0);
        expect([...sampler.returned]).toEqual([[ret, 1]]);
    });

    test("counts nothing while the host runs, and survives a stack pointer outside of memory", () => {
        const { view, sampler } = setup();
        view.setUint32(ESP, 0xfffffffc, true);
        sampler.sample();
        view.setUint32(RUNNING, 0, true);
        sampler.sample();
        expect([sampler.unknown, sampler.idle, sampler.called.size, sampler.returned.size]).toEqual([1, 1, 0, 0]);
    });
});

test("every form of an indirect call is known, a jump is none", () => {
    const calls = [[0xff, 0xd0], [0xff, 0x12], [0xff, 0x14, 0x81], [0xff, 0x52, 8], [0xff, 0x54, 0x24, 8],
        [0xff, 0x15, 1, 2, 3, 4], [0xff, 0x92, 0, 1, 0, 0], [0xff, 0x14, 0x85, 0, 1, 0, 0], [0xff, 0x94, 0x24, 0, 1, 0, 0]];
    const at = (code: number[]) => { const bytes = new Uint8Array(32); bytes.set(code, 16 - code.length); return bytes; };
    for (const code of calls) expect([code, isIndirectCall(at(code), 16)]).toEqual([code, true]);
    for (const code of [[0xff, 0xe0], [0xff, 0x25, 1, 2, 3, 4], [0x90, 0x90]]) expect(isIndirectCall(at(code), 16)).toBe(false);
});