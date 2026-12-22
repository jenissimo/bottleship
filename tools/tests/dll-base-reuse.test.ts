// A rebased DLL that a program loads again returns to its base: the code translated for it
// fits no other.
import { expect, test } from "bun:test";
import { ModuleRegistry } from "../../src/worker/core/module-registry";

const SIZE = 0x20000;

function pool() {
    const registry = new ModuleRegistry();
    return {
        registry,
        load(name: string, size = SIZE): number {
            const baseAddress = registry.allocateBase(size, `c:\\game\\${name}`);
            registry.register({
                name, path: `c:\\game\\${name}`, baseAddress, size, entryPoint: 0, exports: new Map(),
                ordinalExports: new Map(), isRealDll: true, isExecutable: false, initialized: true,
            });
            return baseAddress;
        },
        unload(name: string) { expect(registry.unregister(name)).toBe(true); },
    };
}

test("plugins tried one by one keep their bases when they are loaded for good", () => {
    const { load, unload } = pool();
    const names = ["a.dll", "b.dll", "c.dll"];
    const tried = names.map((name, i) => { const base = load(name, SIZE * (i + 1)); unload(name); return base; });
    const other = load("other.dll");
    expect(names.map((name, i) => load(name, SIZE * (i + 1))).toString()).toBe(tried.toString());
    expect(new Set([...tried, other]).size).toBe(4);
});

test("a base that was taken, or is too small now, is not used", () => {
    const { registry, load, unload } = pool();
    const first = load("a.dll");
    unload("a.dll");
    registry.restoreLayout(first + SIZE, [], registry.captureLayout().lastDllRanges);
    const moved = load("a.dll");
    expect(moved).toBe(first + SIZE);
    unload("a.dll");
    expect(load("b.dll")).toBe(moved + SIZE);
    expect(load("a.dll", SIZE * 2)).toBe(moved + SIZE * 2);
});

test("remembered bases give way when nothing else is free", () => {
    const { registry, load, unload } = pool();
    const first = load("a.dll"), start = first;
    let count = 1;
    unload("a.dll");
    // Every other image is new, so all of the pool ends up remembered.
    for (;; count++) {
        try { load(`n${count}.dll`, 0x1000000); } catch { break; }
        unload(`n${count}.dll`);
        if (count > 40) break;
    }
    expect(count).toBeGreaterThan(40);
    expect(registry.captureLayout()).toMatchObject({ nextDllBase: start, freeDllRanges: [] });
});

test("the snapshot keeps the bases", () => {
    const a = pool(), b = pool();
    a.load("x.dll");
    const base = a.load("y.dll");
    a.unload("y.dll");
    const layout = structuredClone(a.registry.captureLayout());
    b.registry.restoreLayout(layout.nextDllBase, layout.freeDllRanges, layout.lastDllRanges);
    expect(b.registry.captureLayout()).toEqual(layout);
    expect(b.load("z.dll")).not.toBe(base);
    expect(b.load("y.dll")).toBe(base);
});