/**
 * What the programs of a bundle spend their time in. A strong machine finds that out while the game
 * runs; with the list a weak one gets the same module, and a strong one has it at the first start.
 */
import { MAX_WGB_ENTRYPOINT_BYTES, MAX_WGB_HOT_CODE_BYTES, WGB_HOT_CODE_ENTRY } from "@bottleship/formats/wgb/limits";
import { sha256Hex } from "../../src/worker/savestate/chunk-store";
import { decodeHotLists, encodeHotLists, mergeHotLists, type HotList } from "../../src/worker/wwt/hot-list";
import { withBundle } from "./bundle-entry";

interface BundledHotCode {
    lists: Map<string, HotList>;
    /** The names of the bundle's programs by the SHA-256 of their files. */
    programs: Map<string, string>;
}

const readBundled = (bundle: string): Promise<BundledHotCode> => withBundle(bundle, async (archive) => {
    const entry = archive.getEntry(WGB_HOT_CODE_ENTRY);
    const lists = entry ? decodeHotLists(await archive.readEntry(entry, MAX_WGB_HOT_CODE_BYTES)) : new Map<string, HotList>();
    if (!lists) console.warn(`  ${WGB_HOT_CODE_ENTRY} of the bundle is damaged and counts as empty`);
    const programs = new Map<string, string>();
    for (const file of archive.listEntries()) {
        if (/\.exe$/i.test(file.name) && file.uncompressedSize <= MAX_WGB_ENTRYPOINT_BYTES) programs.set(await sha256Hex(new Uint8Array(await archive.readEntry(file, MAX_WGB_ENTRYPOINT_BYTES))), file.name);
    }
    return { lists: lists ?? new Map(), programs };
});

export function describeHotList({ functions, images }: HotList): string {
    return `${functions.length / 3} places in ${images.length} files`;
}

function merge(older: HotList, newer: HotList): HotList {
    return mergeHotLists(older, newer, [...older.images, ...newer.images].map((digest) => ({ digest })));
}

/** `wgb.ts hot-code`: say what the bundle carries, or `write` that with `files` added to it, or, to `replace` it, `files` alone. */
export async function bundleHotCode(bundle: string, files: readonly string[], replace: boolean, write: (entry: string, lists: Uint8Array) => void): Promise<void> {
    const { lists: own, programs } = await readBundled(bundle), lists = replace ? new Map<string, HotList>() : own;
    for (const file of files) {
        const added = decodeHotLists(new Uint8Array(await Bun.file(file).arrayBuffer()));
        if (!added) throw new Error(`${file} is not from \`harness.ts hot-code\``);
        for (const [program, list] of added) {
            const known = lists.get(program);
            lists.set(program, known ? merge(known, list) : list);
        }
    }
    if (files.length) write(WGB_HOT_CODE_ENTRY, encodeHotLists(lists));
    if (!lists.size) console.log("  no list of hot code");
    for (const [program, list] of lists) {
        console.log(`  ${programs.get(program) ?? `${program.slice(0, 12)}… (not an .exe of this bundle)`}: ${describeHotList(list)}`);
    }
}
