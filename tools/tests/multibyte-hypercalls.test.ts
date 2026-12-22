// The WWT module takes a byte for a character in _mbs*. That is right only while the ANSI
// code page has no lead bytes, and _setmbcp can change it.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { hypercallDataManager } from "../../src/worker/core/cpu/hypercall-data";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";

const manager = hypercallDataManager as any;
const KEYS = ["cpu", "wasmMemory", "view", "hpBase", "initialized", "backendSupportsHandler", "registeredEntries"];
const BASE = 0x1000, TABLE = BASE + 0x100;
const MBSLEN = 100, STRLEN = 101;
let saved: Record<string, unknown>, codePage: number, view: DataView;

const handlers = () => [view.getUint8(TABLE + MBSLEN), view.getUint8(TABLE + STRLEN)];
const setCodePage = (page: number) => {
    EmulatorConfig.getInstance().ansiCodePage = page;
    hypercallDataManager.refreshMultibyteHandlers();
};

beforeEach(() => {
    saved = Object.fromEntries(KEYS.map(key => [key, manager[key]]));
    codePage = EmulatorConfig.getInstance().ansiCodePage;
    const buffer = new ArrayBuffer(0x20000);
    view = new DataView(buffer);
    Object.assign(manager, {
        cpu: { wasm_memory: { buffer } }, wasmMemory: buffer, view, hpBase: BASE, initialized: true,
        backendSupportsHandler: () => true, registeredEntries: new Map(),
    });
});
afterEach(() => {
    EmulatorConfig.getInstance().ansiCodePage = codePage;
    manager.multibyteIds.clear();
    Object.assign(manager, saved);
});

test("the module answers _mbs* only under a single-byte code page", () => {
    EmulatorConfig.getInstance().ansiCodePage = 1252;
    hypercallDataManager.registerFunction("msvcrt", "_mbslen", MBSLEN);
    hypercallDataManager.registerFunction("msvcrt", "strlen", STRLEN);
    const bound = handlers();
    expect(bound.every(Boolean)).toBe(true);
    setCodePage(932);
    expect(handlers()).toEqual([0, bound[1]!]);
    setCodePage(1251);
    expect(handlers()).toEqual(bound);
    // A snapshot keeps which entries depend on the page.
    const state = hypercallDataManager.captureState();
    EmulatorConfig.getInstance().ansiCodePage = 932;
    hypercallDataManager.restoreState(state);
    expect(handlers()).toEqual([0, bound[1]!]);
});

test("a call bound under a double-byte code page stays with the host", () => {
    EmulatorConfig.getInstance().ansiCodePage = 936;
    hypercallDataManager.registerFunction("msvcrt", "_mbslen", MBSLEN);
    expect(handlers()[0]).toBe(0);
});

test("a backend that does not list its handlers gets none of the new ones", () => {
    manager.backendSupportsHandler = undefined;
    hypercallDataManager.registerFunction("msvcrt", "_mbslen", MBSLEN);
    hypercallDataManager.registerFunction("msvcrt", "strlen", STRLEN);
    expect(handlers()[0]).toBe(0);
    expect(handlers()[1]).not.toBe(0);
});