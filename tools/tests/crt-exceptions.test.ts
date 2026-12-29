/**
 * The exception classes of the C runtime. exceptions.dll (fixtures/crt-exceptions) uses them as a
 * program does, with handlers, throw tables and derived classes of its own.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { loadGuestDll, type GuestDll } from "./helpers/guest-dll";
import { preserveMemBinding, preserveSavestateParticipants } from "./helpers/scoped-process-state";

preserveMemBinding();
preserveSavestateParticipants();

let dll: GuestDll;
beforeAll(async () => {
    dll = await loadGuestDll(await Bun.file(new URL("./fixtures/crt-exceptions/exceptions.dll", import.meta.url)).bytes());
});
afterAll(() => dll?.dispose());

function said(name: string, ...args: number[]): string[] {
    const out = dll.allocate(0x1000);
    dll.call(name, out, ...args);
    const memory = dll.memory();
    const text = new TextDecoder("latin1").decode(memory.slice(out, memory.indexOf(0, out)));
    expect(dll.process.dispatcher.callbackManager!.getPendingCount()).toBe(0);
    return text.split("\n").filter(Boolean);
}

test("a failed cast to a reference reaches the handlers of bad_cast and its base, under both names", () => {
    expect(said("casts")).toEqual([
        "std::bad_cast: Bad dynamic_cast!",
        "std::exception: Bad dynamic_cast!",
        "bad_cast: Bad dynamic_cast!",
        "exception: Bad dynamic_cast!",
        "cast ",
        "by value: Bad dynamic_cast!",
        "type: class std::bad_cast",
        "is a bad_cast: yes",
        "is a bad_typeid: no",
        "equal: yes",
        "unequal: no",
    ]);
});

test("typeid without an answer throws bad_typeid for NULL and __non_rtti_object for an object without a type", () => {
    // An object whose vtable has no locator in front of it, and one whose locator names no type.
    const objects = dll.allocate(0x80), view = dll.view();
    const vtable = objects + 0x10, locator = objects + 0x40, bareVtable = objects + 0x70;
    [vtable, bareVtable].forEach((address, i) => view.setUint32(objects + i * 4, address, true));
    view.setUint32(vtable - 4, 0, true);
    view.setUint32(bareVtable - 4, locator, true);
    for (let i = 0; i < 5; i++) view.setUint32(locator + i * 4, 0, true);
    expect(said("types", objects, objects + 4)).toEqual([
        "struct Other",
        "std::bad_typeid: Attempted a typeid of NULL pointer!",
        "bad_typeid: Attempted a typeid of NULL pointer!",
        "exception: Attempted a typeid of NULL pointer!",
        "std::__non_rtti_object: Access violation - no RTTI data!",
        "__non_rtti_object: Access violation - no RTTI data!",
        "std::bad_typeid: Bad read pointer - no RTTI data!",
        "cast without RTTI: Access violation - no RTTI data!",
        "before: yes",
        "before: no",
        "before itself: no",
        "raw: .?AUBase@@",
    ]);
});

test("the program throws the classes of the runtime and its own that derive from them", () => {
    expect(said("throws")).toEqual([
        "std::exception: thrown here",
        "exception: bad typeid",
        "derived: mine",
        "sliced: text",
        "std::bad_typeid: text",
    ]);
});

test("an exception copies its text or points to a constant one, and so does a copy of it", () => {
    const crt = dll.msvcrt as unknown as { malloc(bytes: number): number; free(address: number): number };
    const { malloc, free } = crt, held = new Set<number>();
    let taken = 0;
    crt.malloc = bytes => { const at = malloc.call(crt, bytes); held.add(at); taken++; return at; };
    crt.free = at => { expect(held.delete(at)).toBe(true); return free.call(crt, at); };
    expect(said("objects")).toEqual([
        "none: Unknown exception",
        "copied: changes",
        "pointing: Changes",
        "copy of an owner: changes",
        "copy of a pointer: CHanges",
        "assigned: CHanges",
        "assigned: changes",
        "assigned to itself: changes",
        "assigned: Unknown exception",
        "class after an assignment: class std::bad_cast",
        "text after an assignment: other",
        "on the heap: other",
    ]);
    crt.malloc = malloc;
    crt.free = free;
    expect(taken).toBe(8);
    expect(held.size).toBe(0);
});
