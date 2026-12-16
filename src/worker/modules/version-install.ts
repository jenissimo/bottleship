import { isValidUserAddress } from "../core/memory/address-guard";
import { readPeVersionResourceBytes } from "../core/pe-version";
import { System } from "../core/system";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { queryVersionBlock } from "../core/version-block";
import { decodeAnsiString, encodeAnsi, getAnsiCodePage } from "./codepage-utils";
import { encodeUTF16LE } from "./kernel32/file-io-strings";

const VIFF_FORCEINSTALL = 0x0001;
const VIFF_DONTDELETEOLD = 0x0002;
const VIF_TEMPFILE = 0x0001;
const VIF_MISMATCH = 0x0002;
const VIF_SRCOLD = 0x0004;
const VIF_DIFFLANG = 0x0008;
const VIF_DIFFTYPE = 0x0020;
const VIF_CANNOTCREATE = 0x0800;
const VIF_CANNOTDELETECUR = 0x4000;
const VIF_CANNOTREADSRC = 0x10000;
const VIF_CANNOTREADDST = 0x20000;
const VIF_BUFFTOOSMALL = 0x40000;
const MAX_INSTALL_BYTES = 128 * 1024 * 1024;

const szddMagic = [0x53, 0x5a, 0x44, 0x44, 0x88, 0xf0, 0x27, 0x33];

export function expandInstallFile(input: Uint8Array): Uint8Array | null {
    if (!szddMagic.every((byte, i) => byte === input[i])) return input;
    if (input.length < 14 || input[8] !== 0x41) return null;
    const length = new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(10, true);
    if (length > MAX_INSTALL_BYTES || length > (input.length - 14) * 9) return null;
    const output = new Uint8Array(length);
    const window = new Uint8Array(4096).fill(0x20);
    let read = 14, written = 0, cursor = window.length - 16;
    while (written < length) {
        if (read >= input.length) return null;
        const flags = input[read++];
        for (let bit = 1; bit < 256 && written < length; bit <<= 1) {
            if (read >= input.length) return null;
            if (flags & bit) {
                const value = input[read++];
                window[cursor++ & 0xfff] = value;
                output[written++] = value;
            } else {
                if (read + 1 >= input.length) return null;
                const low = input[read++], high = input[read++];
                const start = low | ((high & 0xf0) << 4);
                const count = (high & 15) + 3;
                if (count > length - written) return null;
                for (let i = 0; i < count; i++) {
                    const value = window[(start + i) & 0xfff];
                    window[cursor++ & 0xfff] = value;
                    output[written++] = value;
                }
            }
        }
    }
    return output;
}

function mismatchFlags(installed: Uint8Array, update: Uint8Array): number {
    const currentBlock = readPeVersionResourceBytes(installed);
    const updateBlock = readPeVersionResourceBytes(update);
    const currentRoot = currentBlock && queryVersionBlock(currentBlock, "\\");
    if (!currentBlock || !currentRoot || currentRoot.len < 52) return 0;
    const nextRoot = updateBlock && queryVersionBlock(updateBlock, "\\");
    if (!updateBlock || !nextRoot || nextRoot.len < 52) return VIF_MISMATCH | VIF_SRCOLD;

    const current = new DataView(currentBlock.buffer, currentBlock.byteOffset + currentRoot.offset, 52);
    const next = new DataView(updateBlock.buffer, updateBlock.byteOffset + nextRoot.offset, 52);
    if (current.getUint32(0, true) !== 0xfeef04bd) return 0;
    if (next.getUint32(0, true) !== 0xfeef04bd) return VIF_MISMATCH | VIF_SRCOLD;

    let flags = 0;
    const major = current.getUint32(8, true) - next.getUint32(8, true);
    if (major > 0 || (major === 0 && current.getUint32(12, true) > next.getUint32(12, true))) flags |= VIF_SRCOLD;
    if ([32, 36, 40].some(offset => current.getUint32(offset, true) !== next.getUint32(offset, true))) flags |= VIF_DIFFTYPE;

    const translationKey = "\\VarFileInfo\\Translation";
    const currentLang = queryVersionBlock(currentBlock, translationKey);
    const nextLang = queryVersionBlock(updateBlock, translationKey);
    if (currentLang && nextLang && (currentLang.len !== nextLang.len ||
        currentBlock.subarray(currentLang.offset, currentLang.offset + currentLang.len)
            .some((value, i) => value !== updateBlock[nextLang.offset + i]))) flags |= VIF_DIFFLANG;
    return flags ? flags | VIF_MISMATCH : 0;
}

const join = (dir: string, name: string) => dir.replace(/[\\/]+$/, "") + "\\" + name;

export function verInstallFile(wide: boolean, onInstalled: () => void): ThunkImplementation {
    return async (_ctx, memory, args) => {
        const [flags, sourceNamePtr, destinationNamePtr, sourceDirPtr, destinationDirPtr, currentDirPtr, tempPtr, lengthPtr] =
            args.map(value => value >>> 0);
        const system = System.getInstance();
        const process = system.process;
        const vfs = system.fileSystem;
        if (!process || !isValidUserAddress(lengthPtr, 4, "rw")) return VIF_BUFFTOOSMALL;
        const generation = process.resetGeneration;
        const stillCurrent = () => system.process === process && generation === process.resetGeneration && system.fileSystem === vfs;
        const width = wide ? 2 : 1;
        const read = (pointer: number, limit = 260): string => {
            if (!pointer) return "";
            let end = pointer;
            while (end - pointer < limit * width && isValidUserAddress(end, width, "r")) {
                if (!memory[end] && (!wide || !memory[end + 1])) {
                    const text = memory.subarray(pointer, end);
                    if (!wide) return decodeAnsiString(memory, pointer, end - pointer, getAnsiCodePage());
                    return new TextDecoder("utf-16le", { ignoreBOM: true }).decode(text.slice());
                }
                end += width;
            }
            return "";
        };
        const srcName = read(sourceNamePtr), srcDir = read(sourceDirPtr);
        const dstName = read(destinationNamePtr), dstDir = read(destinationDirPtr) || srcDir;
        const currentDir = read(currentDirPtr);
        const capacity = new DataView(memory.buffer, memory.byteOffset, memory.byteLength).getUint32(lengthPtr, true);
        if (!srcDir || !srcName) return VIF_CANNOTREADSRC;
        if (!dstName || !vfs.directoryExists(dstDir)) return VIF_CANNOTCREATE;
        const destPath = vfs.resolvePath(join(dstDir, dstName));
        const getData = async (path: string) => {
            const handle = vfs.openSync(path, 0x80000000, 3);
            if (!handle) return null;
            const size = vfs.getFileSize(path);
            if (size < 0 || size > MAX_INSTALL_BYTES) return null;
            const data = await vfs.read(handle, size);
            return data.length === size ? data : null;
        };
        const compressedName = srcName.includes(".") ? srcName.slice(0, -1) + "_" : srcName + "._";
        const source = await getData(join(srcDir, srcName)).catch(() => null) ??
            await getData(join(srcDir, compressedName)).catch(() => null);
        if (!source || !stillCurrent()) return VIF_CANNOTREADSRC;
        const currentPath = currentDir && dstName ? vfs.resolvePath(join(currentDir, dstName)) : "";
        const existingPaths = [destPath, ...(currentPath && currentPath.toLowerCase() !== destPath.toLowerCase() ? [currentPath] : [])]
            .filter(path => vfs.fileExists(path));

        const priorTemp = flags & VIFF_FORCEINSTALL ? read(tempPtr, Math.min(capacity, 260)) : "";
        const priorTempPath = priorTemp && !/[\\/:]/.test(priorTemp) ? join(dstDir, priorTemp) : "";
        const priorBytes = priorTempPath && vfs.resolvePath(priorTempPath).toLowerCase() !== destPath.toLowerCase()
            ? await getData(priorTempPath).catch(() => null) : null;
        const update = priorBytes ?? expandInstallFile(source);
        if (!update) return VIF_CANNOTREADSRC;
        if (existingPaths.length && !(flags & VIFF_FORCEINSTALL)) {
            let mismatch = 0;
            for (const path of existingPaths) {
                const installed = await getData(path).catch(() => null);
                if (!installed) return VIF_CANNOTREADDST;
                mismatch |= mismatchFlags(installed, update);
            }
            if (mismatch) {
                const serial = crypto.getRandomValues(new Uint32Array(1))[0].toString(16);
                const tempName = "ver" + serial + ".tmp";
                const output = wide ? encodeUTF16LE(tempName) : encodeAnsi(tempName + "\0");
                const required = output.length / width;
                const publishLength = () => new DataView(process.getCurrentMemory().buffer, process.getCurrentMemory().byteOffset).setUint32(lengthPtr, required, true);
                if (!stillCurrent() || !isValidUserAddress(lengthPtr, 4, "rw")) return mismatch | VIF_BUFFTOOSMALL;
                if (capacity < required || !isValidUserAddress(tempPtr, output.length, "rw")) {
                    publishLength();
                    return mismatch | VIF_BUFFTOOSMALL;
                }
                const path = join(dstDir, tempName);
                if (!await vfs.replaceFile(path, update, false).catch(() => false)) return mismatch | VIF_CANNOTCREATE;
                if (!stillCurrent() || !isValidUserAddress(tempPtr, output.length, "rw") || !isValidUserAddress(lengthPtr, 4, "rw")) {
                    await vfs.deleteFile(path).catch(() => false);
                    return mismatch | VIF_BUFFTOOSMALL;
                }
                process.getCurrentMemory().set(output, tempPtr);
                publishLength();
                return mismatch | VIF_TEMPFILE;
            }
        }
        if (!stillCurrent() || !await vfs.replaceFile(destPath, update).catch(() => false)) return VIF_CANNOTCREATE;
        onInstalled();
        if (priorBytes) await vfs.deleteFile(priorTempPath).catch(() => false);
        if (currentDir && !(flags & VIFF_DONTDELETEOLD)) {
            const previousPath = vfs.resolvePath(join(currentDir, dstName));
            if (previousPath.toLowerCase() !== destPath.toLowerCase() && vfs.fileExists(previousPath) &&
                !await vfs.deleteFile(previousPath).catch(() => false)) return VIF_CANNOTDELETECUR;
        }
        return 0;
    };
}
