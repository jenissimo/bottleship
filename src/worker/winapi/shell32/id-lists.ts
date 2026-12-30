/**
 * Item identifier lists. To a program they are opaque: it gets one for a folder, asks for its path and
 * frees it. Each list here has one item with the path in it, or none, which is the desktop.
 */
import { ansiAndWide, writeText, type Guest, type SharedExports } from "../guest";

const S_OK = 0, E_INVALIDARG = 0x80070057, E_OUTOFMEMORY = 0x8007000e;
const MAX_PATH = 260;

const CSIDL_DESKTOP = 0x00, CSIDL_DESKTOPDIRECTORY = 0x10;

/** Internet, Control Panel, printers, recycle bin, drives, network, connections, computers near me: folders without a path. */
// @transient(constant table)
const WITHOUT_PATH: ReadonlySet<number> = new Set([0x01, 0x03, 0x04, 0x0a, 0x11, 0x12, 0x31, 0x3d]);

/** The first bytes of an item after its length, so that a list of somebody else is not taken for one of ours. */
const PATH_ITEM = 0x4853_5342, CSIDL_ITEM = 0x4853_4342;
const ITEM_HEADER = 2 + 4;

export interface ShellGuest extends Guest {
    /** A block of the task allocator, or 0. */
    allocate(size: number): number;
    /** The folder that a CSIDL names. It exists when this returns. */
    folder(csidl: number): string;
}

/** A list with one item, or an empty one. */
function makeList(guest: ShellGuest, item: { mark: number; text: string } | null): number {
    const itemSize = item ? ITEM_HEADER + item.text.length * 2 : 0, list = guest.allocate(itemSize + 2);
    if (!list) return 0;
    const data = guest.memory.data();
    data.setUint16(list, itemSize, true);
    if (!item) return list;
    data.setUint32(list + 2, item.mark, true);
    for (let i = 0; i < item.text.length; ++i) data.setUint16(list + ITEM_HEADER + i * 2, item.text.charCodeAt(i), true);
    data.setUint16(list + itemSize, 0, true);
    return list;
}

function specialFolderLocation(guest: ShellGuest, csidl: number, listOut: number): number {
    if (!guest.memory.writable(listOut, guest.memory.pointerSize)) return E_INVALIDARG;
    guest.memory.setPointer(listOut, 0);
    const folder = csidl & 0xff;
    const path = folder === CSIDL_DESKTOP || WITHOUT_PATH.has(folder) ? "" : guest.folder(csidl);
    const list = makeList(guest, folder === CSIDL_DESKTOP ? null
        : path ? { mark: PATH_ITEM, text: path } : { mark: CSIDL_ITEM, text: String.fromCharCode(folder) });
    if (!list) return E_OUTOFMEMORY;
    guest.memory.setPointer(listOut, list);
    return S_OK;
}

function pathFromList(guest: ShellGuest, list: number, wide: boolean, path: number): number {
    const { memory } = guest;
    if (!list || !path) return 0;
    const size = memory.u16(list);
    let text = "";
    if (size === 0) text = guest.folder(CSIDL_DESKTOPDIRECTORY);
    else if (size >= ITEM_HEADER && memory.readable(list, size + 2) && memory.u32(list + 2) === PATH_ITEM) {
        for (let at = list + ITEM_HEADER; at < list + size; at += 2) text += String.fromCharCode(memory.u16(at));
    }
    writeText(memory, path, MAX_PATH, text, wide);
    return text ? 1 : 0;
}

export const ID_LIST_EXPORTS: SharedExports<ShellGuest> = {
    SHGetSpecialFolderLocation: ["hip:u", (guest, _window, csidl, listOut) => specialFolderLocation(guest, csidl, listOut)],
    SHGetFolderLocation: ["hihup:u", (guest, _window, csidl, _token, _reserved, listOut) => specialFolderLocation(guest, csidl, listOut)],
    ...ansiAndWide<ShellGuest>("SHGetPathFromIDList", "pp:u", wide => (guest, list, path) => pathFromList(guest, list, wide, path)),
};
