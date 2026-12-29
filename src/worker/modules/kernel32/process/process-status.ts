/**
 * The process status functions. Since Windows 7 they are kernel32's, as K32…, and psapi.dll has the
 * same ones under their old names.
 * https://learn.microsoft.com/en-us/windows/win32/api/psapi/
 */
import { moduleFileName, processModule, processModules } from '../../../core/process-modules';
import type { PebLoaderModule } from '../../../core/teb-manager';
import type { ThunkImplementation } from '../../../core/thunking/thunk-dispatcher';
import { encodeAnsiWithin } from '../../../core/memory/ansi-text';
import { Mem } from '../../../core/memory/mem-accessor';
import { System } from '../../../core/system';
import { resolveDosDeviceTarget } from '../file-io-volume';
import { getVirtualProcessManager, VIRTUAL_CURRENT_PROCESS_ID } from './virtual-process-manager';

const ERROR_INVALID_HANDLE = 6;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_INVALID_ADDRESS = 487;
const PROCESS_MEMORY_COUNTERS_SIZE = 40;
const PROCESS_MEMORY_COUNTERS_EX_SIZE = 44;

function fail(error: number): number {
    System.getInstance().scheduler.setLastError(error);
    return 0;
}

/** Copies what fits, with its zero, and returns the number of characters without it. */
function writeText(text: string, ptr: number, size: number, wide: boolean): number {
    if (!ptr || !size) return fail(ERROR_INSUFFICIENT_BUFFER);
    if (!wide) {
        const bytes = encodeAnsiWithin(text, size - 1);
        return Mem.writeBytes(ptr, bytes) === bytes.length && Mem.writeUint8(ptr + bytes.length, 0) ? bytes.length : 0;
    }
    const copied = Math.min(text.length, size - 1);
    for (let i = 0; i < copied; i++) if (!Mem.writeUint16(ptr + i * 2, text.charCodeAt(i))) return 0;
    return Mem.writeUint16(ptr + copied * 2, 0) ? copied : 0;
}

/** "C:\GAME\GAME.EXE" as the kernel names it, below the device of its drive. */
function devicePath(path: string): string {
    return (resolveDosDeviceTarget(path.slice(0, 2)) ?? path.slice(0, 2)) + path.slice(2);
}

/** (hProcess, hModule, name, size) */
const moduleText = (textOf: (module: PebLoaderModule) => string, wide: boolean): ThunkImplementation => (_ctx, _mem, args) => {
    const module = processModule(args[1]);
    return module ? writeText(textOf(module), args[2] >>> 0, args[3] >>> 0, wide) : fail(ERROR_INVALID_HANDLE);
};

/** (hProcess, address, name, size): the file that is mapped at an address, of which only the modules are known here. */
const mappedFileName = (wide: boolean): ThunkImplementation => (_ctx, _mem, args) => {
    const address = args[1] >>> 0, module = processModules().find(({ base, size }) => address >= base && address < base + size);
    return module ? writeText(devicePath(module.path), args[2] >>> 0, args[3] >>> 0, wide) : fail(ERROR_INVALID_ADDRESS);
};

/** (hProcess, name, size), which fails when the name does not fit. */
const processImageFileName = (wide: boolean): ThunkImplementation => (_ctx, _mem, args) => {
    const path = devicePath(System.getInstance().executablePath);
    return path.length < args[2] >>> 0 ? writeText(path, args[1] >>> 0, args[2] >>> 0, wide) : fail(ERROR_INSUFFICIENT_BUFFER);
};

/** (hProcess, handles, bytes, needed). All modules have the same width, so the filter of the Ex form changes nothing. */
const enumProcessModules: ThunkImplementation = (_ctx, _mem, args) => {
    const modules = processModules(), list = args[1] >>> 0, needed = args[3] >>> 0;
    const fits = Math.min(modules.length, (args[2] >>> 0) >>> 2);
    for (let i = 0; i < fits; i++) if (!Mem.writeUint32(list + i * 4, modules[i].base)) return 0;
    // The size of the whole list, so that the caller can come again with a larger buffer.
    return !needed || Mem.writeUint32(needed, modules.length * 4) ? 1 : 0;
};

export const exports: Record<string, ThunkImplementation> = {
    // BOOL (DWORD* ids, DWORD bytes, DWORD* needed)
    'K32EnumProcesses': (_ctx, _mem, args) => {
        const list = args[0] >>> 0, needed = args[2] >>> 0;
        const ids = [...new Set([VIRTUAL_CURRENT_PROCESS_ID >>> 0, ...getVirtualProcessManager().listProcessSnapshotEntries().map(({ pid }) => pid)])];
        // "needed" says what was written. The caller sees that the list is cut when that is the size of its buffer.
        const fits = Math.min(ids.length, (args[1] >>> 0) >>> 2);
        for (let i = 0; i < fits; i++) if (!Mem.writeUint32(list + i * 4, ids[i])) return 0;
        return !needed || Mem.writeUint32(needed, fits * 4) ? 1 : 0;
    },
    'K32EnumProcessModules': enumProcessModules,
    'K32EnumProcessModulesEx': enumProcessModules,
    'K32GetModuleBaseNameA': moduleText(moduleFileName, false),
    'K32GetModuleBaseNameW': moduleText(moduleFileName, true),
    'K32GetModuleFileNameExA': moduleText(({ path }) => path, false),
    'K32GetModuleFileNameExW': moduleText(({ path }) => path, true),
    'K32GetMappedFileNameA': mappedFileName(false),
    'K32GetMappedFileNameW': mappedFileName(true),
    'K32GetProcessImageFileNameA': processImageFileName(false),
    'K32GetProcessImageFileNameW': processImageFileName(true),

    // BOOL (HANDLE process, HMODULE module, MODULEINFO* { base, size, entry point }, DWORD bytes)
    'K32GetModuleInformation': (_ctx, _mem, args) => {
        const info = args[2] >>> 0;
        if (!info || args[3] >>> 0 < 12) return fail(ERROR_INSUFFICIENT_BUFFER);
        const module = processModule(args[1]);
        if (!module) return fail(ERROR_INVALID_HANDLE);
        return Mem.writeUint32(info, module.base) && Mem.writeUint32(info + 4, module.size) && Mem.writeUint32(info + 8, module.entryPoint) ? 1 : 0;
    },

    // Pages only go to the disk under pressure, and there is no disk for them here.
    'K32EmptyWorkingSet': () => 1,

    // BOOL (HANDLE process, PROCESS_MEMORY_COUNTERS* counters, DWORD bytes)
    //   +0 cb +4 PageFaultCount +8 PeakWorkingSetSize +12 WorkingSetSize +16/20 QuotaPeak/PagedPoolUsage
    //   +24/28 QuotaPeak/NonPagedPoolUsage +32 PagefileUsage +36 PeakPagefileUsage; _EX: +40 PrivateUsage
    //
    // From the allocator's own accounting: a caller polls this to decide when to drop its caches, and with
    // a fixed number it would free either nothing or everything, all the time.
    'K32GetProcessMemoryInfo': (_ctx, _mem, args) => {
        const counters = args[1] >>> 0, bytes = args[2] >>> 0;
        if (!counters || bytes < PROCESS_MEMORY_COUNTERS_SIZE) return fail(ERROR_INSUFFICIENT_BUFFER);
        const metrics = System.getInstance().process?.memory.getMetrics();
        const current = metrics?.currentBytes ?? 0, peak = metrics?.peakBytes ?? current;
        // Page faults and pool quotas are not counted here. Nothing is paged out, so what is committed is resident.
        const values = [bytes, 0, peak, current, 0, 0, 0, 0, current, peak];
        if (bytes >= PROCESS_MEMORY_COUNTERS_EX_SIZE) values.push(current);
        return values.every((value, i) => Mem.writeUint32(counters + i * 4, value >>> 0)) ? 1 : 0;
    },
};
