/** Icons and cursors: found among the resources of a module, read from a file, made by the program, copied and destroyed. */
import type { SystemResourceProvider } from "../../core/resources/system-resource-provider";
import { animateCursor, cursorAnimationOf } from "../../modules/user32/cursor-animation";
import { composeIconFromBits, iconBitsLength } from "../../modules/user32/icon-bits";
import { getCurrentCursorHandle } from "../../modules/user32/shared-state";
import { getSystemCursorHandle } from "../../modules/user32/system-cursors";
import { getSystemIconHandle } from "../../modules/user32/system-icons";
import type { VirtualFileSystem } from "../../runtime/filesystem/vfs";
import { ansiAndWide, fail, readText, type SharedExports } from "../guest";
import { struct } from "../struct";
import { loadIconResource, rankIconGroup, readIconFile, readIconResource, resizeIconPicture, type FindResource, type IconPicture } from "./icon-image";
import type { UserGuest } from "./user-guest";

const FILE_NOT_FOUND = 2, INVALID_DATA = 13, NOT_SUPPORTED = 50, INVALID_PARAMETER = 87, NO_ACCESS = 998;
const INVALID_CURSOR_HANDLE = 1402, RESOURCE_NAME_NOT_FOUND = 1814;
const GENERIC_READ = 0x80000000, OPEN_EXISTING = 3;
export const IMAGE_BITMAP = 0, IMAGE_ICON = 1, IMAGE_CURSOR = 2;
const LR_COPYRETURNORG = 4, LR_COPYDELETEORG = 8, LR_LOADFROMFILE = 0x10, LR_DEFAULTSIZE = 0x40, LR_SHARED = 0x8000;
/** SM_CXICON, SM_CYICON, SM_CXCURSOR and SM_CYCURSOR. */
const USUAL_SIZE = 32;
const LARGEST_SIZE = 4096, LARGEST_FILE = 16 << 20;
const FIRST_SYSTEM_IMAGE = 32512, LAST_SYSTEM_IMAGE = 32672;

export const ICONINFO = struct({ fIcon: "u32", xHotspot: "u32", yHotspot: "u32", hbmMask: "ptr", hbmColor: "ptr" });

/** An icon or a cursor in the table of user objects. One that belongs to Windows is not the program's to destroy. */
interface Image {
    type: "ICON" | "CURSOR";
    width: number; height: number; pixels: Uint8Array;
    xHotspot?: number; yHotspot?: number;
    shared?: boolean; systemCursorId?: number; systemIconId?: number;
}

export interface IconGuest extends UserGuest {
    readonly files?: VirtualFileSystem;
    /** The table of user objects. */
    readonly images: Pick<SystemResourceProvider, "registerUserObject" | "getUserObject" | "unregisterUserObject">;
    /** What LR_SHARED has loaded, by module, kind, name and size. */
    readonly sharedImages: Map<string, { handle: number; image: Image }>;
    resourcesOf(module: number): FindResource;
    /** The calling thread waits for `work`, which resolves to what the function answers. Returns PARKED. */
    park(work: Promise<number>): number;
}

function imageOf({ images }: IconGuest, handle: number): Image | undefined {
    const object = handle ? images.getUserObject(handle) : undefined;
    return object?.type === "ICON" || object?.type === "CURSOR" ? object : undefined;
}

const isWindowsOwn = (image: Image): boolean => image.shared === true || image.systemCursorId !== undefined || image.systemIconId !== undefined;

function add(guest: IconGuest, cursor: boolean, picture: IconPicture, shared = false): { handle: number; image: Image } {
    const { width, height, pixels, xHotspot, yHotspot, animation } = picture;
    const image: Image & { loading: boolean } = {
        type: cursor ? "CURSOR" : "ICON", width, height, pixels, loading: false, ...(cursor && { xHotspot, yHotspot }), ...(shared && { shared }),
    };
    if (animation) animateCursor(image, animation);
    return { handle: guest.images.registerUserObject(image), image };
}

function loadFile(guest: IconGuest, cursor: boolean, path: string, width: number, height: number): number {
    const { files } = guest, file = files?.openSync(path, GENERIC_READ, OPEN_EXISTING);
    if (!files || !file) return fail(guest, FILE_NOT_FOUND);
    const size = files.getFileSize(file.path), report = guest.kernel.captureLastError();
    if (size <= 0 || size > LARGEST_FILE) return fail(guest, INVALID_DATA);
    const read = async (): Promise<number> => {
        const data = new Uint8Array(size), generation = files.mountGeneration;
        const count = await files.readInto(file, data, 0, size);
        // Another game may run by now, and the table of handles is its own.
        if (files.mountGeneration !== generation) return 0;
        const picture = readIconFile(data.subarray(0, count), width, height);
        if (picture) return add(guest, cursor, picture).handle;
        report(INVALID_DATA);
        return 0;
    };
    return guest.park(read().catch(() => { report(INVALID_DATA); return 0; }));
}

/** A name of the form "#123" is the number. */
const numberInName = (name: string): number | string => /^#\d+$/.test(name) ? Number(name.slice(1)) : name;

/** LoadImage for everything but bitmaps, which gdi32 knows. */
export function loadImage(
    guest: IconGuest, wide: boolean, module: number, name: number, kind: number, width: number, height: number, flags: number,
): number {
    if (kind !== IMAGE_ICON && kind !== IMAGE_CURSOR) return fail(guest, kind === IMAGE_BITMAP ? NOT_SUPPORTED : INVALID_PARAMETER);
    if (flags & LR_DEFAULTSIZE) {
        width ||= USUAL_SIZE;
        height ||= USUAL_SIZE;
    }
    if (width < 0 || height < 0 || width > LARGEST_SIZE || height > LARGEST_SIZE) return fail(guest, INVALID_PARAMETER);
    const cursor = kind === IMAGE_CURSOR, text = name > 0xffff ? readText(guest.memory, name, wide) : undefined;
    if (flags & LR_LOADFROMFILE) return text ? loadFile(guest, cursor, text, width, height) : fail(guest, FILE_NOT_FOUND);
    if (module === 0) {
        if (name < FIRST_SYSTEM_IMAGE || name > LAST_SYSTEM_IMAGE) return fail(guest, RESOURCE_NAME_NOT_FOUND);
        return cursor ? getSystemCursorHandle(name) : getSystemIconHandle(name);
    }
    const wanted = text === undefined ? name : numberInName(text), key = JSON.stringify([module, kind, wanted, width, height]);
    const shared = (flags & LR_SHARED) !== 0, known = shared ? guest.sharedImages.get(key) : undefined;
    if (known && guest.images.getUserObject(known.handle) === known.image) return known.handle;
    const picture = loadIconResource(guest.resourcesOf(module), cursor, wanted, width, height);
    if (!picture) return fail(guest, RESOURCE_NAME_NOT_FOUND);
    const added = add(guest, cursor, picture, shared);
    if (shared) guest.sharedImages.set(key, added);
    return added.handle;
}

const loadUsual = (kind: number) => (wide: boolean) => (guest: IconGuest, module: number, name: number): number =>
    loadImage(guest, wide, module, name, kind, 0, 0, LR_SHARED | LR_DEFAULTSIZE);

const loadCursorFromFile = (wide: boolean) => (guest: IconGuest, name: number): number =>
    // A number is what the user has chosen for that cursor of the system.
    name > 0xffff ? loadImage(guest, wide, 0, name, IMAGE_CURSOR, 0, 0, LR_LOADFROMFILE | LR_DEFAULTSIZE) : getSystemCursorHandle(name);

/** CopyImage for an icon or a cursor. The copy is the program's own, whatever the original is. */
export function copyImage(guest: IconGuest, handle: number, _kind: number, width: number, height: number, flags: number): number {
    const image = imageOf(guest, handle);
    if (!image) return fail(guest, INVALID_CURSOR_HANDLE);
    if (width < 0 || height < 0 || width > LARGEST_SIZE || height > LARGEST_SIZE) return fail(guest, INVALID_PARAMETER);
    if (flags & LR_DEFAULTSIZE) {
        width ||= USUAL_SIZE;
        height ||= USUAL_SIZE;
    }
    const picture: IconPicture = {
        width: image.width, height: image.height, pixels: image.pixels, xHotspot: image.xHotspot ?? 0, yHotspot: image.yHotspot ?? 0,
        animation: cursorAnimationOf(image),
    };
    const resized = resizeIconPicture(picture, width, height);
    if (flags & LR_COPYRETURNORG && resized === picture) return handle;
    const copy = add(guest, image.type === "CURSOR", { ...resized, pixels: resized.pixels.slice() }).handle;
    if (flags & LR_COPYDELETEORG) destroy(guest, handle);
    return copy;
}

/** Windows answers TRUE for what is its own and keeps it, and FALSE for the cursor on the screen. */
function destroy(guest: IconGuest, handle: number): number {
    const image = imageOf(guest, handle);
    if (!image) return fail(guest, INVALID_CURSOR_HANDLE);
    if (isWindowsOwn(image)) return 1;
    if (handle === getCurrentCursorHandle()) return 0;
    guest.images.unregisterUserObject(handle);
    return 1;
}

/** Both masks have one bit per pixel and rows of whole words. */
function createCursor(
    guest: IconGuest, _module: number, xHotspot: number, yHotspot: number, width: number, height: number, andBits: number, xorBits: number,
): number {
    if (width <= 0 || height <= 0 || width > LARGEST_SIZE || height > LARGEST_SIZE) return fail(guest, INVALID_PARAMETER);
    const { memory } = guest, size = iconBitsLength(width, height, 1);
    if (!memory.readable(andBits, size) || !memory.readable(xorBits, size)) return fail(guest, NO_ACCESS);
    const pixels = composeIconFromBits(memory.bytes(andBits, size), memory.bytes(xorBits, size), width, height, 1);
    return add(guest, true, { width, height, pixels, xHotspot, yHotspot }).handle;
}

function createFromResource(
    guest: IconGuest, bits: number, size: number, icon: number, version: number, width: number, height: number, flags: number,
): number {
    if (version !== 0x20000 && version !== 0x30000) return fail(guest, INVALID_PARAMETER);
    if (flags & LR_DEFAULTSIZE) {
        width ||= USUAL_SIZE;
        height ||= USUAL_SIZE;
    }
    if (width < 0 || height < 0 || width > LARGEST_SIZE || height > LARGEST_SIZE) return fail(guest, INVALID_PARAMETER);
    if (!guest.memory.readable(bits, size)) return fail(guest, NO_ACCESS);
    const picture = readIconResource(guest.memory.bytes(bits, size), icon === 0, width, height);
    return picture ? add(guest, icon === 0, picture).handle : fail(guest, INVALID_DATA);
}

/** `group` is a RT_GROUP_ICON or RT_GROUP_CURSOR resource, whose size only the resource itself tells. */
function lookupId(guest: IconGuest, group: number, icon: number, width: number, height: number): number {
    const { memory } = guest;
    if (!memory.readable(group, 6)) return 0;
    const size = 6 + 14 * memory.u16(group + 4);
    return memory.readable(group, size) ? rankIconGroup(memory.bytes(group, size), icon === 0, width || USUAL_SIZE, height || USUAL_SIZE)[0] ?? 0 : 0;
}

/** What works for every program. LoadCursor, LoadIcon, LoadImage and CopyImage are in LOAD_EXPORTS. */
export const ICON_EXPORTS: SharedExports<IconGuest> = {
    ...ansiAndWide("LoadCursorFromFile", "p:h", loadCursorFromFile),
    CopyIcon: ["h:h", (guest, handle) => copyImage(guest, handle, IMAGE_ICON, 0, 0, 0)],
    CreateCursor: ["hiiiipp:h", createCursor],
    CreateIconFromResource: ["puuu:h", (guest, bits, size, icon, version) => createFromResource(guest, bits, size, icon, version, 0, 0, LR_DEFAULTSIZE)],
    CreateIconFromResourceEx: ["puuuiiu:h", createFromResource],
    LookupIconIdFromDirectory: ["pu:i", (guest, group, icon) => lookupId(guest, group, icon, 0, 0)],
    LookupIconIdFromDirectoryEx: ["puiiu:i", lookupId],
    DestroyIcon: ["h:u", destroy],
    DestroyCursor: ["h:u", destroy],
};

/** The i386 module answers these itself for bitmaps and for what a program expects of a cursor that is missing. */
export const LOAD_EXPORTS: SharedExports<IconGuest> = {
    ...ansiAndWide("LoadCursor", "hp:h", loadUsual(IMAGE_CURSOR)),
    ...ansiAndWide("LoadIcon", "hp:h", loadUsual(IMAGE_ICON)),
    ...ansiAndWide("LoadImage", "hpuiiu:h", wide => (guest, module, name, kind, width, height, flags) =>
        loadImage(guest, wide, module!, name!, kind!, width!, height!, flags!)),
    CopyImage: ["huiiu:h", copyImage],
};

/**
 * For programs whose bitmaps are user objects. The bitmaps are the program's to delete. The mask is white
 * where the screen shows, and an icon without colors gets a color bitmap all the same.
 */
export function getIconInfo(guest: IconGuest, handle: number, info: number): number {
    const image = imageOf(guest, handle), { memory } = guest, at = ICONINFO[memory.pointerSize];
    if (!image) return fail(guest, INVALID_CURSOR_HANDLE);
    if (!memory.writable(info, at.size)) return fail(guest, NO_ACCESS);
    const { type, width, height, pixels } = image, icon = type === "ICON", mask = new Uint8Array(pixels.length);
    for (let i = 0; i < pixels.length; i += 4) {
        mask.fill(pixels[i + 3] === 0 ? 255 : 0, i, i + 3);
        mask[i + 3] = 255;
    }
    const bitmap = (bits: number, contents: Uint8Array) => guest.images.registerUserObject({
        type: "BITMAP", name: 0, width, height, loading: false, pixels: contents, bmBpp: bits, compatibleBitmap: false, compatibleEmpty: false,
    });
    memory.setU32(info + at.fIcon, +icon);
    memory.setU32(info + at.xHotspot, icon ? width >> 1 : image.xHotspot ?? 0);
    memory.setU32(info + at.yHotspot, icon ? height >> 1 : image.yHotspot ?? 0);
    memory.setPointer(info + at.hbmMask, bitmap(1, mask));
    memory.setPointer(info + at.hbmColor, bitmap(32, pixels.slice()));
    return 1;
}
