import type { IconGuest } from "../../winapi/user32/icons";
import type { Desktop } from "./desktop";
import type { Win64Memory } from "./memory";

const DIRECTORY = 0x80000000;
type Resource = { address: bigint; size: number };

// Offsets inside IMAGE_RESOURCE_DIRECTORY are relative to the resource root. Only
// the terminal IMAGE_RESOURCE_DATA_ENTRY is relative to the module base.
function resource(memory: Win64Memory, module: bigint, type: number, name: string | number): Resource | undefined {
    if (!memory.valid(module, 64) || memory.view(module, 2).getUint16(0, true) !== 0x5a4d) return;
    const pe = module + BigInt(memory.u32(module + 60n));
    if (!memory.valid(pe, 160) || memory.u32(pe) !== 0x4550) return;
    const opt = memory.view(pe + 24n, 136);
    if (opt.getUint16(0, true) !== 0x20b || opt.getUint32(108, true) < 3) return;
    const imageSize = opt.getUint32(56, true), rva = opt.getUint32(128, true), size = opt.getUint32(132, true);
    const root = module + BigInt(rva);
    if (!rva || size < 16 || rva + size > imageSize || !memory.valid(root, size)) return;
    const v = memory.view(root, size);
    let offset = 0;
    for (const level of [type, name, undefined]) {
        if (offset + 16 > size) return;
        const count = v.getUint16(offset + 12, true) + v.getUint16(offset + 14, true);
        if (!count || offset + 16 + count * 8 > size) return;
        let found: number | undefined;
        for (let i = 0; i < count; ++i) {
            const entry = offset + 16 + i * 8, key = v.getUint32(entry, true);
            if (typeof level === "number" && level !== key) continue;
            if (typeof level === "string") {
                const at = key & ~DIRECTORY;
                if (!(key & DIRECTORY) || at + 2 > size || v.getUint16(at, true) !== level.length ||
                    at + 2 + 2 * level.length > size) continue;
                let label = "";
                for (let j = 0; j < level.length; ++j) label += String.fromCharCode(v.getUint16(at + 2 + 2 * j, true));
                if (label.toUpperCase() !== level.toUpperCase()) continue;
            }
            found = v.getUint32(entry + 4, true);
            break;
        }
        if (found === undefined || !!(found & DIRECTORY) !== (level !== undefined)) return;
        offset = found & ~DIRECTORY;
    }
    if (offset + 16 > size) return;
    const data = v.getUint32(offset, true), length = v.getUint32(offset + 4, true), address = module + BigInt(data);
    if (data + length > imageSize || !memory.valid(address, length)) return;
    return { address, size: length };
}

/** What the functions for icons and cursors use of the program. */
export function windowResources(memory: Win64Memory, desktop: Desktop) {
    const { resourceProvider } = desktop, owned = new Set<number>();
    const guest: Pick<IconGuest, "files" | "images" | "sharedImages" | "resourcesOf"> = {
        files: desktop.fileSystem,
        sharedImages: new Map(),
        images: {
            registerUserObject(image) {
                const handle = resourceProvider?.registerUserObject(image) ?? 0;
                owned.add(handle);
                return handle;
            },
            getUserObject: handle => resourceProvider?.getUserObject(handle),
            unregisterUserObject(handle) {
                owned.delete(handle);
                return resourceProvider?.unregisterUserObject(handle);
            },
        },
        resourcesOf: module => (type, name) => {
            const found = resource(memory, BigInt(module), type, name);
            return found && memory.bytes(found.address, found.size);
        },
    };
    return { guest, dispose() {
        for (const handle of owned) resourceProvider?.unregisterUserObject(handle);
        owned.clear();
        guest.sharedImages.clear();
    } };
}
