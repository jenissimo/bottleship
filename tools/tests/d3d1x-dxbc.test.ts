import { describe, expect, test } from "bun:test";
import { DXBC_MAX_BYTES, DxbcError, parseDxbc, parseDxbcShader } from "../../src/worker/backends/d3d1x/dxbc";

const ascii = (text: string) => new TextEncoder().encode(text);
const words = (...values: number[]) => new Uint8Array(Uint32Array.from(values).buffer);
const ret = 0x0100003e;

function blob(...parts: [string, Uint8Array][]): Uint8Array {
    let at = 32 + parts.length * 4;
    const bytes = new Uint8Array(at + parts.reduce((n, [, data]) => n + 8 + data.length, 0));
    const view = new DataView(bytes.buffer);
    bytes.set(ascii("DXBC"));
    bytes.set(words(1, bytes.length, parts.length), 20);
    parts.forEach(([id, data], i) => {
        view.setUint32(32 + i * 4, at, true);
        bytes.set(ascii(id), at);
        view.setUint32(at + 4, data.length, true);
        bytes.set(data, at + 8);
        at += 8 + data.length;
    });
    return bytes;
}

function withNames(header: Uint8Array, names: string): Uint8Array {
    const bytes = new Uint8Array(header.length + names.length);
    bytes.set(header);
    bytes.set(ascii(names), header.length);
    return bytes;
}

describe("D3D10/11 DXBC container", () => {
    test("takes a bounded snapshot of an unaligned source and preserves unknown chunks", () => {
        const original = blob(["PRIV", words(123)], ["SHDR", words(0x10041, 3, ret)]);
        const memory = new Uint8Array(original.length + 17);
        memory.set(original, 3);
        const parsed = parseDxbcShader(memory.subarray(3), "vertex");
        memory.fill(0);
        expect(parsed.bytes).toEqual(original);
        expect(parsed.chunks.map(c => [c.fourCC, c.offset, c.data.byteLength])).toEqual([
            ["PRIV", 40, 4], ["SHDR", 52, 12],
        ]);
        expect(parsed.chunks[0].data).toEqual(words(123));
        expect(parsed.shader).toEqual({
            stage: "vertex", major: 4, minor: 1, tokens: Uint32Array.of(0x10041, 3, ret),
        });
    });

    test("reads the actual program version independently of the part FourCC", () => {
        const stages = ["pixel", "vertex", "geometry", "hull", "domain", "compute"] as const;
        for (const [id, stage] of stages.entries()) {
            const parsed = parseDxbcShader(blob(["SHEX", words(id << 16 | 0x50, 3, ret)]));
            expect(parsed.shader.stage).toBe(stage);
            expect(parsed.shader.major).toBe(5);
        }
        expect(parseDxbcShader(blob(["SHDR", words(0x50040, 3, ret)])).shader.stage).toBe("compute");
        expect(parseDxbcShader(blob(["SHDR", words(0x50, 3, ret)])).shader.major).toBe(5);
        expect(() => parseDxbcShader(blob(["SHDR", words(0x40, 3, ret)]), "vertex")).toThrow(DxbcError);
    });

    test("rejects broken token extents, invalid versions and ambiguous programs", () => {
        for (const data of [
            words(0x40, 2), words(0x40, 4, ret), words(0x40, 2, ret), new Uint8Array(13),
            words(0x60050, 3, ret), words(0x30040, 3, ret), words(0x60, 3, ret), words(0x150, 3, ret),
        ]) expect(() => parseDxbc(blob(["SHDR", data]))).toThrow(DxbcError);
        const code = words(0x50, 3, ret);
        expect(() => parseDxbc(blob(["SHDR", code], ["SHEX", code]))).toThrow(DxbcError);
    });

    test("caps the declared snapshot and chunk directory, independently of backing storage", () => {
        const bytes = new Uint8Array(DXBC_MAX_BYTES + 1);
        bytes.set(blob());
        expect(parseDxbc(bytes).bytes.length).toBe(32);
        new DataView(bytes.buffer).setUint32(24, bytes.length, true);
        expect(() => parseDxbc(bytes)).toThrow(DxbcError);
        const chunks = Array.from({ length: 256 }, (): [string, Uint8Array] => ["PRIV", words()]);
        expect(parseDxbc(blob(...chunks)).chunks.length).toBe(256);
        expect(() => parseDxbc(blob(...chunks, chunks[0]))).toThrow(DxbcError);
    });

    test("enforces the declared extent even with extra accessible bytes after it", () => {
        const good = blob(["STAT", words(42)], ["SHDR", words(0x40, 3, ret)]);
        for (const [offset, value] of [
            [0, 0], [20, 2], [24, good.length - 1], [24, good.length + 1], [24, 31],
            [28, 0xffffffff], [32, 36], [32, 0xffffffff], [36, good.length - 4],
            [36, 40], [44, 8], [44, 0xffffffff],
        ]) {
            const bytes = good.slice();
            new DataView(bytes.buffer).setUint32(offset, value, true);
            expect(() => parseDxbc(bytes)).toThrow(DxbcError);
        }
        for (let end = 0; end < good.length; ++end) {
            expect(() => parseDxbc(good.subarray(0, end))).toThrow(DxbcError);
        }
    });
});

describe("DXBC signature layouts", () => {
    test("reads a standalone ISGN with a shared name and distinct indices", () => {
        const data = withNames(words(2, 8, 56, 2, 0, 3, 0, 0x0103, 56, 3, 0, 3, 1, 0x0c0c), "TexCoord\0");
        const bytes = blob(["ISGN", data]);
        const parsed = parseDxbc(bytes);
        expect(parsed.shader).toBeNull();
        expect(() => parseDxbcShader(bytes)).toThrow(DxbcError);
        expect(parsed.inputSignature).toEqual([
            { semanticName: "TexCoord", semanticIndex: 2, systemValueType: 0, componentType: 3,
                register: 0, mask: 3, readWriteMask: 1, stream: 0, minPrecision: 0 },
            { semanticName: "TexCoord", semanticIndex: 3, systemValueType: 0, componentType: 3,
                register: 1, mask: 12, readWriteMask: 12, stream: 0, minPrecision: 0 },
        ]);
    });

    test("keeps output never-written masks and the special register sentinel", () => {
        const legacy = withNames(words(1, 8, 32, 0, 65, 3, 0xffffffff, 0x0e01), "SV_Depth\0");
        const stream = withNames(words(1, 8, 2, 36, 1, 0, 1, 3, 0x0c03), "COLOR\0");
        expect(parseDxbc(blob(["OSGN", legacy])).outputSignature[0]).toMatchObject({
            semanticName: "SV_Depth", register: 0xffffffff, systemValueType: 65, readWriteMask: 14,
        });
        expect(parseDxbc(blob(["OSG5", stream])).outputSignature[0]).toMatchObject({
            semanticName: "COLOR", stream: 2, register: 3, readWriteMask: 12, minPrecision: 0,
        });
    });

    test("uses the part-local row offset and decodes extended stream and precision", () => {
        const extended = withNames(words(1, 12, 0, 1, 44, 2, 0, 3, 5, 0x0707, 1), "UV\0");
        const parsed = parseDxbc(blob(["ISG1", extended], ["OSG1", extended], ["PSG1", extended]));
        for (const signature of [parsed.inputSignature, parsed.outputSignature, parsed.patchConstantSignature]) {
            expect(signature[0]).toEqual({
                semanticName: "UV", semanticIndex: 2, systemValueType: 0, componentType: 3,
                register: 5, mask: 7, readWriteMask: 7, stream: 1, minPrecision: 1,
            });
        }
        expect(parseDxbc(blob(["PCSG", words(0, 8)])).patchConstantSignature).toEqual([]);
    });

    test("rejects counts, offsets and semantic strings escaping their signature", () => {
        for (const part of [
            words(0), words(1, 0), words(0xffffffff, 8), words(1, 0xfffffff0),
            words(1, 8, 4, 0, 0, 0, 0, 0), words(1, 8, 0xffffffff, 0, 0, 0, 0, 0),
            withNames(words(1, 8, 32, 0, 0, 0, 0, 0), "NAME"),
        ]) expect(() => parseDxbc(blob(["ISGN", part], ["STAT", words(0)]))).toThrow(DxbcError);
    });

    test("bounds semantic scans and reflection allocations even for shared names", () => {
        function signature(n: number, name: string) {
            const offset = 8 + n * 24;
            const rows = Array.from({ length: n }, (_, i) => [offset, i, 0, 3, i, 15]);
            return blob(["ISGN", withNames(words(n, 8, ...rows.flat()), name + "\0")]);
        }
        expect(parseDxbc(signature(128, "A".repeat(256))).inputSignature.length).toBe(128);
        expect(() => parseDxbc(signature(129, "A"))).toThrow(DxbcError);
        expect(() => parseDxbc(signature(1, "A".repeat(257)))).toThrow(DxbcError);
        expect(() => parseDxbc(signature(1, "A\x7f"))).toThrow(DxbcError);
    });
});
