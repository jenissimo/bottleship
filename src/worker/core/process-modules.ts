import { loadedHleModules, materializedHleModules } from './hle-module-images';
import { SYSTEM32_DIR } from './dll-search-order';
import { System } from './system';
import type { PebLoaderModule } from './teb-manager';

/**
 * The modules of this process in the loader's order: the program, ntdll, kernel32, then the others.
 *
 * PEB->Ldr, the toolhelp snapshot and EnumProcessModules answer from this one list. Crash reporters
 * compare two of them and take a difference for a damaged process, and hook installers look for
 * kernel32 or user32 in whichever they walk.
 */
export function processModules(): PebLoaderModule[] {
    const native = (System.getInstance().process?.moduleRegistry?.getAllModules() ?? [])
        .filter(m => m.isExecutable || m.isRealDll)
        .map(m => {
            const name = m.path?.split('\\').pop() || m.name;
            return {
                name, path: m.path || `C:\\${name}`, base: m.baseAddress >>> 0, size: m.size,
                entryPoint: m.entryPoint ? (m.baseAddress + m.entryPoint) >>> 0 : 0, program: m.isExecutable === true,
            };
        });
    // The system maps ntdll into every process, whether the program imports it or not.
    const ntdll = materializedHleModules().filter(m => m.name === 'ntdll');
    const provided = [...ntdll, ...loadedHleModules().filter(m => m.name !== 'ntdll')].map(m => ({
        name: m.name === 'kernel32' ? 'KERNEL32.DLL' : `${m.name}.dll`,
        // As GetModuleFileName spells it.
        path: `${SYSTEM32_DIR}${m.name.toUpperCase()}.DLL`,
        base: m.base >>> 0, size: m.size, entryPoint: 0, program: false,
    }));
    const place = (m: { name: string; program: boolean }) => m.program ? 0 : ['ntdll.dll', 'KERNEL32.DLL'].indexOf(m.name) + 1 || 3;
    return [...native, ...provided].sort((a, b) => place(a) - place(b)).map(({ program, ...m }) => m);
}

/** The module at this address. NULL and the usual base of a program mean the program, wherever it is. */
export function processModule(handle: number): PebLoaderModule | undefined {
    const base = System.getInstance().process?.moduleRegistry?.resolvePeModuleBase(handle >>> 0) ?? handle >>> 0;
    return processModules().find(m => m.base === base >>> 0);
}

/** The name of the file, which is the name that toolhelp and psapi give a module. */
export function moduleFileName({ path }: PebLoaderModule): string {
    return path.split('\\').pop()!;
}
