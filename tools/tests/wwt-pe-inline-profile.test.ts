import { expect, test } from "bun:test";
import { peInlineProfile } from "../../src/worker/wwt/pe-profile";
import { peAotCacheKey } from "../../src/worker/wwt/pe-aot-cache";
import { sha256Hex } from "../../src/worker/savestate/chunk-store";
import { WwtCompiler } from "../../src/worker/wwt/translator";

function encode(pairs: unknown, base = 0x80000000) {
    return peInlineProfile("image", base, 0x4000, pc => pc >= base + 0x1000 && pc < base + 0x3000,
        { version: 1, images: { image: pairs } });
}

const high = [0x2040, 0x1000];
const low = [0x1020, 0x2030];

test("PE inline hints preserve priority and exclude invalid, duplicate and non-code edges", () => {
    const bytes = encode([high, [-1, 0x1000], [0x1020, 0x1020], [0x1010, 0x1000, 0x2000],
        [0x800, 0x1000], [0x1010, 0x3010], ["4096", 0x1000], [0x1020, 0x1000 + 0.5], null, high, low]);
    expect(bytes).toEqual(Uint8Array.of(0x40, 0x20, 0, 0x80, 0, 0x10, 0, 0x80,
        0x20, 0x10, 0, 0x80, 0x30, 0x20, 0, 0x80));
    expect(encode([high], 0xffffe000)).toBeUndefined();
    expect(encode(Array(512).fill(high))).toEqual(encode([high]));
    expect(encode(Array(513).fill(high))).toBeUndefined();
    expect(encode([])).toBeUndefined();
    for (const source of [null, {}, { version: 1, images: { other: [high] } }, { version: 2, images: { image: [high] } }]) {
        expect(peInlineProfile("image", 0, 0x4000, () => true, source)).toBeUndefined();
    }
});

test("inline order and rebasing affect AOT identity without changing unprofiled keys", async () => {
    const image = Uint8Array.of(1, 2, 3);
    const key = (profile?: Uint8Array<ArrayBuffer>) => peAotCacheKey(image, "test", profile);
    const original = await sha256Hex(new TextEncoder().encode("test/" + await sha256Hex(image))) + ".wasm";
    expect(await key()).toBe(original);
    expect(await key(encode([]))).toBe(original);
    const trained = await key(encode([high, low]));
    expect(trained).not.toBe(original);
    expect(await key(encode([high, high, low]))).toBe(trained);
    expect(await key(encode([low, high]))).not.toBe(trained);
    expect(await key(encode([high, low], 0x400000))).not.toBe(trained);
});

test("ABI11 passes independent u64 discovery seeds and little-endian u32 edge pairs, with progress optional", () => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const data = new DataView(memory.buffer);
    data.setUint32(4096, 1, true);
    data.setUint8(4100, 42);
    let next = 64;
    const calls: string[] = [];
    const wasm = {
        memory,
        wwt_alloc(n: number) { next += n; return next - n; },
        wwt_free() {},
        wwt_pe_aot_policy_version: () => 2,
        wwt_translate_pe() { calls.push("default"); return 4096; },
        wwt_translate_pe_with_progress() { calls.push("progress"); return 4096; },
        wwt_translate_pe_with_inline_profile(_file: number, _len: number, seeds: number, n: number,
            opt: number, _flags: number, edges: number, count: number, progress: number) {
            expect(n).toBe(1);
            expect(opt).toBe(1);
            expect(data.getBigUint64(seeds, true)).toBe(0x81234567n);
            expect(count).toBe(2);
            expect(Array.from({ length: 4 }, (_, i) => data.getUint32(edges + i * 4, true)))
                .toEqual([0x80002040, 0x80001000, 0x80001020, 0x80002030]);
            calls.push("inline" + progress);
            return 4096;
        },
    };
    const run = (progress: boolean, version: number, profile?: Uint8Array<ArrayBuffer>) => {
        const compiler: WwtCompiler = Object.assign(Object.create(WwtCompiler.prototype), {
            wasm, abi: { version, fault: {} }, peProgress: progress ? () => {} : undefined, heapLimit: 65536,
        });
        expect(compiler.translatePe(Uint8Array.of(0x4d), [0x81234567], 0x8000000, false, true, "ignore", profile))
            .toEqual(Uint8Array.of(42));
    };
    const profile = encode([high, low]);
    run(false, 11);
    run(true, 11);
    run(false, 11, profile);
    run(true, 11, profile);
    run(false, 11, Uint8Array.of(1));
    run(false, 10, profile);
    Reflect.deleteProperty(wasm, "wwt_translate_pe_with_inline_profile");
    run(true, 11, profile);
    expect(calls).toEqual(["default", "progress", "inline0", "inline1", "default", "default", "progress"]);
});
