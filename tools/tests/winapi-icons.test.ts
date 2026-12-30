/** Icons and cursors: their pictures, and the functions of user32 that load, make, copy and destroy them through both ABIs. */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { animateCursor, playCursor, stopCursor } from "../../src/worker/modules/user32/cursor-animation";
import { exports32 } from "../../src/worker/winapi/guest32";
import { iconGuest32 } from "../../src/worker/winapi/user32/icon-guest32";
import { decodeIconPicture, rankIconGroup, readIconFile, resizeIconPicture, type IconPicture } from "../../src/worker/winapi/user32/icon-image";
import { getIconInfo } from "../../src/worker/winapi/user32/icons";
import { installFakeOpfs } from "./fixtures/fake-opfs";
import { guestRigs, type GuestRig } from "./helpers/both-abis";
import { mountShipped } from "./helpers/shipped-files";

const words = (...values: number[]) => values.flatMap(value => [value & 255, value >> 8 & 255]);
const dwords = (...values: number[]) => values.flatMap(value => [...words(value), ...words(value >>> 16)]);
const text = (value: string) => [...new TextEncoder().encode(value)];

interface Drawing {
    bits?: number;
    palette?: number[];
    /** The value of a pixel, top row first. */
    color?: (x: number, y: number) => number;
    masked?: (x: number, y: number) => boolean;
}

/** An ICONIMAGE: header, palette, colors and mask, bottom row first. */
function dib(width: number, height: number, { bits = 32, palette = [], color = () => 0, masked = () => false }: Drawing = {}): number[] {
    const rows = (depth: number, value: (x: number, y: number) => number) => Array.from({ length: height }, (_, i) => {
        const row = new Uint8Array((width * depth + 31 >> 5) * 4);
        for (let x = 0; x < width; ++x) {
            const pixel = value(x, height - 1 - i);
            if (depth < 8) row[x * depth >> 3]! |= pixel << 8 - depth - (x * depth & 7);
            else for (let byte = 0; byte < depth / 8; ++byte) row[x * depth / 8 + byte] = pixel >>> 8 * byte;
        }
        return [...row];
    }).flat();
    return [
        ...dwords(40, width, height * 2), ...words(1, bits), ...dwords(0, 0, 0, 0, palette.length, 0), ...dwords(...palette),
        ...rows(bits, color), ...rows(1, (x, y) => +masked(x, y)),
    ];
}

const solid = (size: number, argb: number) => dib(size, size, { color: () => argb });
const cursorDib = (x: number, y: number, image: number[]) => [...words(x, y), ...image];
const sized = (image: number[]) => ({ size: image[4]!, bits: image[14]!, image });

/** An .ico file, or a .cur file when hot spots are given. */
function file(images: number[][], spots?: [number, number][]): number[] {
    let offset = 6 + 16 * images.length;
    const entries = images.map((image, i) => {
        const at = offset;
        offset += image.length;
        return [image[4]!, image[4]!, 0, 0, ...(spots ? words(...spots[i]!) : words(1, image[14]!)), ...dwords(image.length, at)];
    });
    return [...words(0, spots ? 2 : 1, images.length), ...entries.flat(), ...images.flat()];
}

const group = (cursor: boolean, entries: { size: number; bits: number; image: number[]; id: number }[]) => [
    ...words(0, cursor ? 2 : 1, entries.length),
    ...entries.flatMap(({ size, bits, image, id }) =>
        [...(cursor ? words(size, size * 2) : [size, size, 0, 0]), ...words(1, bits), ...dwords(image.length), ...words(id)]),
];

const chunk = (name: string, body: number[]) => [...text(name), ...dwords(body.length), ...body, ...(body.length & 1 ? [0] : [])];

function animated(frames: number[][], { steps = frames.length, rate = 6, rates, sequence }: { steps?: number; rate?: number; rates?: number[]; sequence?: number[] } = {}): number[] {
    const body = [
        ...text("ACON"), ...chunk("anih", dwords(36, frames.length, steps, 0, 0, 0, 0, rate, 1)),
        ...(rates ? chunk("rate", dwords(...rates)) : []), ...(sequence ? chunk("seq ", dwords(...sequence)) : []),
        ...chunk("LIST", [...text("fram"), ...frames.flatMap(frame => chunk("icon", frame))]),
    ];
    return [...text("RIFF"), ...dwords(body.length), ...body];
}

const alphas = ({ pixels }: IconPicture) => [...pixels].filter((_, i) => i % 4 === 3);
const first = ({ pixels }: { pixels: Uint8Array }) => [...pixels.subarray(0, 4)];
const RED = 0xffff0000, GREEN = 0xff00ff00, BLUE = 0xff0000ff;

describe("pictures", () => {
    const decode = (image: number[], cursor = false) => decodeIconPicture(Uint8Array.from(image), cursor)!;

    test.each([
        [1, [0x000000, 0x4080c0], 1], [4, [0, 0, 0, 0x4080c0], 3], [8, [0, 0x4080c0], 1], [24, [], 0x4080c0], [32, [], 0xff4080c0],
    ])("%i bits per pixel", (bits, palette, value) => {
        const { width, height, pixels } = decode(dib(3, 2, { bits, palette, color: (x, y) => x === 2 && y === 0 ? value : 0, masked: (x, y) => x === 0 && y === 1 }));
        expect([width, height]).toEqual([3, 2]);
        expect([...pixels.subarray(8, 12)]).toEqual([0x40, 0x80, 0xc0, 0xff]);
        // Below, the first pixel lets the screen show.
        expect(pixels[3 * 4 + 3]).toBe(0);
    });

    test("16 bits per pixel are five for each color", () => {
        expect(first(decode(dib(1, 1, { bits: 16, color: () => 31 << 10 | 16 << 5 })))).toEqual([255, 132, 0, 255]);
    });

    test("any alpha makes the mask meaningless, none leaves it in charge", () => {
        const masked = (x: number) => x === 0;
        expect(alphas(decode(dib(3, 1, { color: x => x === 1 ? 0 : 0x80204060, masked })))).toEqual([0x80, 0, 0x80]);
        expect(alphas(decode(dib(3, 1, { color: () => 0, masked })))).toEqual([0, 255, 255]);
    });

    test("where the screen would be inverted there is black", () => {
        expect(first(decode(dib(1, 1, { bits: 1, palette: [0, 0xffffff], color: () => 1, masked: () => true })))).toEqual([0, 0, 0, 255]);
    });

    test("a cursor has a hot spot, an icon has its center", () => {
        expect(decode(cursorDib(3, 5, solid(8, RED)), true)).toMatchObject({ xHotspot: 3, yHotspot: 5 });
        expect(decode(solid(8, RED))).toMatchObject({ xHotspot: 4, yHotspot: 4 });
    });

    test("nothing comes of a picture that is cut off, compressed or a PNG", () => {
        const whole = solid(4, RED);
        expect(decode(whole.slice(0, -1))).toBeNull();
        expect(decode(whole.map((byte, i) => i === 16 ? 1 : byte))).toBeNull();
        expect(decode([0x89, ...text("PNG"), ...new Array(60).fill(0)])).toBeNull();
    });

    test("another size keeps the hot spot in its place", () => {
        const picture = decode(cursorDib(3, 1, dib(4, 2, { color: x => x < 2 ? RED : BLUE })), true), larger = resizeIconPicture(picture, 8, 0);
        expect(larger).toMatchObject({ width: 8, height: 2, xHotspot: 6, yHotspot: 1 });
        expect([3, 4].map(x => [...larger.pixels.subarray(x * 4, x * 4 + 3)])).toEqual([[255, 0, 0], [0, 0, 255]]);
        expect(resizeIconPicture(picture, 4, 2)).toBe(picture);
    });

    test("the nearest size wins, then the most colors", () => {
        const entries = [[16, 32], [32, 4], [32, 8], [48, 32]].map(([size, bits], i) => ({ size: size!, bits: bits!, image: [], id: i + 1 }));
        for (const cursor of [false, true]) {
            const data = Uint8Array.from(group(cursor, entries));
            expect(rankIconGroup(data, cursor, 32, 32)).toEqual([3, 2, 1, 4]);
            expect(rankIconGroup(data, cursor, 100, 100)[0]).toBe(4);
            expect(rankIconGroup(data, !cursor, 32, 32)).toEqual([]);
        }
    });

    test("a file with a PNG gives its next best picture", () => {
        const png = solid(32, GREEN).map((byte, i) => i < 4 ? [0x89, 0x50, 0x4e, 0x47][i]! : byte);
        expect(first(readIconFile(Uint8Array.from(file([png, solid(16, RED)])), 32, 32)!)).toEqual([255, 0, 0, 255]);
    });
});

describe("animated cursors", () => {
    const frame = (argb: number) => file([solid(4, argb)], [[1, 2]]);
    const read = (data: number[]) => readIconFile(Uint8Array.from(data), 0, 0);

    test("pictures one after the other, for sixtieths of a second", () => {
        const cursor = read(animated([frame(RED), frame(GREEN)], { rate: 6 }))!;
        expect(cursor).toMatchObject({ width: 4, xHotspot: 1, yHotspot: 2 });
        expect(first(cursor)).toEqual([255, 0, 0, 255]);
        expect(cursor.animation!.pictures.map(first)).toEqual([[255, 0, 0, 255], [0, 255, 0, 255]]);
        expect(cursor.animation!.steps).toEqual([{ picture: 0, ms: 100 }, { picture: 1, ms: 100 }]);
    });

    test("an order and times of their own", () => {
        const cursor = read(animated([frame(RED), frame(GREEN)], { steps: 3, rates: [3, 6, 12], sequence: [1, 0, 1] }))!;
        expect(first(cursor)).toEqual([0, 255, 0, 255]);
        expect(cursor.animation!.steps).toEqual([{ picture: 1, ms: 50 }, { picture: 0, ms: 100 }, { picture: 1, ms: 200 }]);
    });

    test("a single picture stands still", () => {
        expect(read(animated([frame(RED)]))!.animation).toBeUndefined();
    });

    test("nothing comes of a file that is cut off", () => {
        expect(read(animated([frame(RED), frame(GREEN)]).slice(0, -8))).toBeNull();
    });

    test("on the screen", () => {
        const waiting: { next: () => void; ms: number }[] = [];
        const set = spyOn(globalThis, "setTimeout").mockImplementation(((next: () => void, ms: number) => { waiting.push({ next, ms }); return waiting.length; }) as never);
        const clear = spyOn(globalThis, "clearTimeout").mockImplementation((() => { waiting.length = 0; }) as never);
        try {
            const cursor = {}, shown: number[][] = [], { animation } = read(animated([frame(RED), frame(GREEN)], { steps: 3, rates: [3, 6, 12], sequence: [0, 0, 1] }))!;
            const pass = () => { const { next, ms } = waiting.shift()!; next(); return ms; };
            animateCursor(cursor, animation!);
            playCursor(cursor, picture => { shown.push(first(picture)); });
            // The first picture is there already, and the second step shows it again.
            expect([pass(), pass(), pass()]).toEqual([50, 100, 200]);
            expect(shown).toEqual([[0, 255, 0, 255], [255, 0, 0, 255]]);
            playCursor({}, () => {});
            expect(waiting).toEqual([]);
        } finally {
            stopCursor();
            set.mockRestore();
            clear.mockRestore();
        }
    });
});

type Resources = Readonly<Record<number, Readonly<Record<string, number[]>>>>;

/** A module that has nothing but resources, by type and by number or name. */
function moduleWith(rig: GuestRig, resources: Resources): number {
    const image = new Uint8Array(0x8000), view = new DataView(image.buffer), root = 0x200, wide = rig.memory.pointerSize === 8, optional = 0x98;
    const put = (at: number, bytes: number[]) => { image.set(bytes, at); };
    let free = 0;
    const take = (size: number) => { const at = free; free += size + 3 & ~3; return at; };
    const directory = (entries: [key: number, make: () => number][]): number => {
        const at = take(16 + 8 * entries.length);
        put(root + at + 14, words(entries.length));
        entries.forEach(([key, make], i) => { put(root + at + 16 + 8 * i, dwords(key, make())); });
        return at;
    };
    const DIRECTORY = 0x80000000;
    const keyOf = (name: string) => {
        if (/^\d+$/.test(name)) return Number(name);
        const at = take(2 + 2 * name.length);
        put(root + at, words(name.length, ...[...name].map(char => char.charCodeAt(0))));
        return (at | DIRECTORY) >>> 0;
    };
    const below = (make: () => number) => () => (make() | DIRECTORY) >>> 0;
    directory(Object.entries(resources).map(([type, named]) => [Number(type), below(() => directory(Object.entries(named).map(([name, bytes]) =>
        [keyOf(name), below(() => directory([[1033, () => {
            const entry = take(16), at = take(bytes.length);
            put(root + entry, dwords(root + at, bytes.length));
            put(root + at, bytes);
            return entry;
        }]]))])))]));
    put(0, words(0x5a4d));
    put(0x3c, dwords(0x80));
    put(0x80, dwords(0x4550));
    put(optional, words(wide ? 0x20b : 0x10b));
    view.setUint32(optional + 56, image.length, true);
    view.setUint32(optional + (wide ? 108 : 92), 16, true);
    put(optional + (wide ? 128 : 112), dwords(root, free));
    return rig.data(image);
}

describe.each(guestRigs())("%s", (abi, create) => {
    const IMAGE_BITMAP = 0, IMAGE_ICON = 1, IMAGE_CURSOR = 2;
    const LR_COPYRETURNORG = 4, LR_COPYDELETEORG = 8, LR_LOADFROMFILE = 0x10, LR_DEFAULTSIZE = 0x40, LR_SHARED = 0x8000;
    const FILE_NOT_FOUND = 2, INVALID_DATA = 13, NOT_SUPPORTED = 50, INVALID_PARAMETER = 87, NO_ACCESS = 998, INVALID_CURSOR = 1402, NAME_NOT_FOUND = 1814;
    const IDC_ARROW = 32512, IDI_APPLICATION = 32512, VERSION = 0x30000;

    const object = (handle: number) => SystemResourceProvider.getInstance().getUserObject(handle);
    const refused = (rig: GuestRig, error: number, name: string, ...args: number[]) => {
        expect(rig.call(name, ...args)).toBe(0);
        expect(rig.lastError()).toBe(error);
    };
    const ansi = (rig: GuestRig, value: string) => rig.data([...text(value), 0]);
    const wide = (rig: GuestRig, value: string) => rig.data(words(...[...value, "\0"].map(char => char.charCodeAt(0))));

    const small = solid(16, RED), usual = solid(32, GREEN), pointer = cursorDib(7, 9, solid(32, BLUE));
    const icons = group(false, [{ ...sized(small), id: 1 }, { ...sized(usual), id: 2 }]);
    const program = (rig: GuestRig) => moduleWith(rig, {
        1: { 1: pointer }, 3: { 1: small, 2: usual }, 12: { 40: group(true, [{ size: 32, bits: 32, image: pointer, id: 1 }]) },
        14: { 7: icons, MAIN: icons }, 21: { 50: animated([file([solid(32, RED)], [[1, 1]]), file([solid(32, GREEN)], [[1, 1]])]) },
    });

    describe("resources", () => {
        test("by number, by name, and by a number in the name", () => {
            const rig = create(), module = program(rig);
            for (const name of [7, ansi(rig, "main"), ansi(rig, "#7")]) {
                expect(object(rig.call("LoadImageA", module, name, IMAGE_ICON, 16, 16, 0))).toMatchObject({ type: "ICON", width: 16, height: 16 });
            }
            expect(first(object(rig.call("LoadImageW", module, wide(rig, "Main"), IMAGE_ICON, 0, 0, LR_DEFAULTSIZE)))).toEqual([0, 255, 0, 255]);
            refused(rig, NAME_NOT_FOUND, "LoadImageA", module, 8, IMAGE_ICON, 0, 0, 0);
            refused(rig, NAME_NOT_FOUND, "LoadImageA", module, 7, IMAGE_CURSOR, 0, 0, 0);
            refused(rig, INVALID_PARAMETER, "LoadImageA", module, 7, 3, 0, 0, 0);
            refused(rig, INVALID_PARAMETER, "LoadImageA", module, 7, IMAGE_ICON, -1, 0, 0);
            if (abi === "AMD64") refused(rig, NOT_SUPPORTED, "LoadImageA", module, 7, IMAGE_BITMAP, 0, 0, 0);
        });

        test("a size that is not there is made from the nearest one", () => {
            const rig = create(), icon = object(rig.call("LoadImageA", program(rig), 7, IMAGE_ICON, 20, 18, 0));
            expect(icon).toMatchObject({ width: 20, height: 18 });
            expect(icon.pixels.length).toBe(20 * 18 * 4);
            expect(first(icon)).toEqual([255, 0, 0, 255]);
        });

        test("LoadCursor and LoadIcon answer the same handle each time and keep it", () => {
            const rig = create(), module = program(rig);
            for (const [load, name, destroy] of [["LoadCursorA", 40, "DestroyCursor"], ["LoadIconW", 7, "DestroyIcon"]] as const) {
                const handle = rig.call(load, module, name);
                expect(rig.call(load, module, name)).toBe(handle);
                expect(rig.call(destroy, handle)).toBe(1);
                expect(object(handle)).toMatchObject({ width: 32, height: 32, shared: true });
            }
            expect(object(rig.call("LoadCursorW", module, 40))).toMatchObject({ type: "CURSOR", xHotspot: 7, yHotspot: 9 });
        });

        test("without LR_SHARED each call has an image of its own", () => {
            const rig = create(), module = program(rig), load = (flags: number) => rig.call("LoadImageA", module, 7, IMAGE_ICON, 32, 32, flags);
            const [one, two] = [load(0), load(0)];
            expect(one).not.toBe(two);
            expect(rig.call("DestroyIcon", one)).toBe(1);
            refused(rig, INVALID_CURSOR, "DestroyIcon", one);
            expect(object(two)).not.toBeNull();
            expect(load(LR_SHARED)).toBe(load(LR_SHARED));
        });

        test("an animated cursor", () => {
            const rig = create(), cursor = object(rig.call("LoadCursorA", program(rig), 50));
            expect(cursor).toMatchObject({ type: "CURSOR", width: 32, xHotspot: 1 });
            expect(first(cursor)).toEqual([255, 0, 0, 255]);
        });

        test("without a module they are those of Windows", () => {
            const rig = create(), arrow = rig.call("LoadCursorA", 0, IDC_ARROW);
            expect(rig.call("LoadImageA", 0, IDC_ARROW, IMAGE_CURSOR, 0, 0, LR_SHARED)).toBe(arrow);
            expect(rig.call("DestroyCursor", arrow)).toBe(1);
            expect(rig.call("LoadCursorW", 0, IDC_ARROW)).toBe(arrow);
            expect(rig.call("LoadIconA", 0, IDI_APPLICATION)).not.toBe(0);
            refused(rig, NAME_NOT_FOUND, "LoadCursorA", 0, 40);
        });
    });

    describe("files", () => {
        let games = 0;
        const navigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
        beforeAll(() => { installFakeOpfs(); });
        afterAll(() => { if (navigator) Object.defineProperty(globalThis, "navigator", navigator); });
        const disk = async (shipped: Record<string, number[]>) => create(await mountShipped(`test:icons-${abi}-${++games}`, shipped));

        test("a cursor", async () => {
            const rig = await disk({ "data/hand.cur": file([solid(32, RED), solid(48, BLUE)], [[4, 6], [12, 24]]) });
            const load = async (name: string, ...args: number[]) => object((await rig.finish(name, ...args)).result);
            expect(await load("LoadCursorFromFileA", ansi(rig, "data\\hand.cur"))).toMatchObject({ type: "CURSOR", width: 32, xHotspot: 4, yHotspot: 6 });
            const path = wide(rig, "C:\\DATA\\HAND.CUR"), large = await load("LoadImageW", 0, path, IMAGE_CURSOR, 0, 0, LR_LOADFROMFILE);
            expect(large.width).toBeOneOf([32, 48]);
            const exact = await load("LoadImageW", 0, path, IMAGE_CURSOR, 48, 48, LR_LOADFROMFILE);
            expect(exact).toMatchObject({ width: 48, xHotspot: 12, yHotspot: 24 });
            expect(first(exact)).toEqual([0, 0, 255, 255]);
        });

        test("an animated cursor and an icon", async () => {
            const rig = await disk({ "wait.ani": animated([file([solid(32, GREEN)], [[2, 3]]), file([solid(32, RED)], [[2, 3]])]), "game.ico": file([small, usual]) });
            const wait = await rig.finish("LoadCursorFromFileW", wide(rig, "wait.ani")), icon = await rig.finish("LoadImageA", 0, ansi(rig, "game.ico"), IMAGE_ICON, 16, 16, LR_LOADFROMFILE);
            expect(object(wait.result)).toMatchObject({ type: "CURSOR", width: 32, xHotspot: 2, yHotspot: 3 });
            expect(object(icon.result)).toMatchObject({ type: "ICON", width: 16 });
        });

        test("one that is missing or something else", async () => {
            const rig = await disk({ "notes.cur": text("not a cursor at all") });
            expect(await rig.finish("LoadCursorFromFileA", ansi(rig, "gone.cur"))).toEqual({ result: 0, error: FILE_NOT_FOUND });
            expect(await rig.finish("LoadCursorFromFileA", ansi(rig, "notes.cur"))).toEqual({ result: 0, error: INVALID_DATA });
        });

        test("a number is a cursor of Windows", async () => {
            const rig = await disk({});
            expect(rig.call("LoadCursorFromFileA", IDC_ARROW)).toBe(rig.call("LoadCursorA", 0, IDC_ARROW));
        });
    });

    describe("made by the program", () => {
        test("a cursor from two masks", () => {
            const rig = create();
            // Rows are whole words: the screen, white, black and the inverted screen.
            const and = rig.data([0b10010000, 0]), xor = rig.data([0b01010000, 0]);
            const cursor = rig.call("CreateCursor", 0, 2, 0, 4, 1, and, xor);
            expect(object(cursor)).toMatchObject({ type: "CURSOR", width: 4, height: 1, xHotspot: 2, yHotspot: 0 });
            expect([...object(cursor).pixels]).toEqual([0, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0, 255]);
            refused(rig, INVALID_PARAMETER, "CreateCursor", 0, 0, 0, 0, 1, and, xor);
            refused(rig, NO_ACCESS, "CreateCursor", 0, 0, 0, 4, 1, 0, xor);
            expect(rig.call("DestroyCursor", cursor)).toBe(1);
        });

        test("the cursor on the screen cannot be destroyed", () => {
            const rig = create(), masks = rig.data([0, 0]), cursor = rig.call("CreateCursor", 0, 0, 0, 1, 1, masks, masks), before = rig.call("SetCursor", cursor);
            expect(rig.call("DestroyCursor", cursor)).toBe(0);
            rig.call("SetCursor", before);
            expect(rig.call("DestroyCursor", cursor)).toBe(1);
        });

        test("from the bits of a resource", () => {
            const rig = create(), make = (bits: number[], icon: number, ...rest: number[]) =>
                rig.call(rest.length ? "CreateIconFromResourceEx" : "CreateIconFromResource", rig.data(bits), bits.length, icon, VERSION, ...rest);
            expect(object(make(small, 1))).toMatchObject({ type: "ICON", width: 32, height: 32 });
            expect(object(make(pointer, 0, 0, 0, 0))).toMatchObject({ type: "CURSOR", width: 32, xHotspot: 7, yHotspot: 9 });
            expect(object(make(small, 1, 24, 24, 0))).toMatchObject({ width: 24, height: 24 });
            refused(rig, INVALID_DATA, "CreateIconFromResource", rig.data(64), 64, 1, VERSION);
            refused(rig, INVALID_PARAMETER, "CreateIconFromResource", rig.data(small), small.length, 1, 0x10000);
            refused(rig, NO_ACCESS, "CreateIconFromResource", 0, 64, 1, VERSION);
        });

        test("the number of the best resource in a group", () => {
            const rig = create(), directory = rig.data(icons);
            expect(rig.call("LookupIconIdFromDirectory", directory, 1)).toBe(2);
            expect(rig.call("LookupIconIdFromDirectoryEx", directory, 1, 16, 16, 0)).toBe(1);
            expect(rig.call("LookupIconIdFromDirectory", directory, 0)).toBe(0);
        });
    });

    describe("copies", () => {
        test("the copy of what Windows owns is the program's own", () => {
            const rig = create(), arrow = rig.call("LoadCursorA", 0, IDC_ARROW), copy = rig.call("CopyIcon", arrow);
            expect(copy).not.toBe(arrow);
            const { type, width, height, xHotspot, yHotspot } = object(arrow);
            expect(object(copy)).toMatchObject({ type, width, height, xHotspot, yHotspot });
            expect(rig.call("DestroyCursor", copy)).toBe(1);
            expect(object(copy)).toBeNull();
            expect(object(arrow)).not.toBeNull();
            refused(rig, INVALID_CURSOR, "CopyIcon", copy);
        });

        test("in another size, instead of the original, or the original itself", () => {
            const rig = create(), icon = rig.call("LoadImageA", program(rig), 7, IMAGE_ICON, 32, 32, 0);
            const copy = (...args: number[]) => rig.call("CopyImage", icon, IMAGE_ICON, ...args);
            expect(object(copy(16, 0, 0))).toMatchObject({ width: 16, height: 32 });
            expect(copy(32, 32, LR_COPYRETURNORG)).toBe(icon);
            expect(copy(16, 16, LR_COPYRETURNORG)).not.toBe(icon);
            expect(copy(0, 0, LR_COPYDELETEORG)).not.toBe(0);
            expect(object(icon)).toBeNull();
        });
    });
});

describe("GetIconInfo of a 32-bit program", () => {
    const [[, create]] = guestRigs() as [readonly [string, () => GuestRig]];
    const infos = exports32({ GetIconInfo: ["hp:u", getIconInfo] }, iconGuest32);
    const handles: number[] = [];
    afterEach(() => { for (const handle of handles.splice(0)) SystemResourceProvider.getInstance().unregisterUserObject(handle); });

    test("hot spot, mask and colors", () => {
        const rig = create(), provider = SystemResourceProvider.getInstance(), info = rig.data(20);
        const ask = (handle: number) => {
            const result = infos.GetIconInfo!({} as never, rig.memory.bytes(0, 0), [handle, info]);
            const values = Array.from({ length: 5 }, (_, i) => rig.memory.u32(info + 4 * i));
            handles.push(handle, values[3]!, values[4]!);
            return { result, icon: values[0], spot: values.slice(1, 3), mask: provider.getUserObject(values[3]!), color: provider.getUserObject(values[4]!) };
        };
        const cursor = ask(rig.call("CreateCursor", 0, 3, 1, 4, 2, rig.data([0x80, 0, 0, 0]), rig.data([0x70, 0, 0xf0, 0])));
        expect(cursor).toMatchObject({ result: 1, icon: 0, spot: [3, 1], mask: { type: "BITMAP", width: 4, height: 2, bmBpp: 1 }, color: { bmBpp: 32 } });
        expect([...cursor.mask.pixels.subarray(0, 8)]).toEqual([255, 255, 255, 255, 0, 0, 0, 255]);
        expect([...cursor.color.pixels.subarray(0, 8)]).toEqual([0, 0, 0, 0, 255, 255, 255, 255]);
        const bits = rig.data(solid(16, RED));
        expect(ask(rig.call("CreateIconFromResourceEx", bits, solid(16, RED).length, 1, 0x30000, 0, 0, 0))).toMatchObject({ result: 1, icon: 1, spot: [8, 8] });
    });
});
