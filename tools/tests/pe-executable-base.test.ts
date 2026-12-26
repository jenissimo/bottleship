import { expect, test } from 'bun:test';
import { APIRegistry } from '../../src/worker/core/api-registry';
import { AddressSpace } from '../../src/worker/core/memory/address-space';
import { PELoader } from '../../src/worker/core/pe-loader';
import { System } from '../../src/worker/core/system';
import { setGuestProcessorCount } from '../../src/worker/core/guest-cpu-identity';
import { ThunkGenerator } from '../../src/worker/core/thunking/thunk-generator';

const DEFAULT_BASE = 0x00400000;
const ENTRY_RVA = 0x1000;

function executable(preferredBase: number, withRelocations: boolean): Uint8Array {
    const bytes = new Uint8Array(0x400);
    const view = new DataView(bytes.buffer);
    const opt = 0x58;
    view.setUint16(0, 0x5a4d, true);
    view.setUint32(0x3c, 0x40, true);
    view.setUint32(0x40, 0x4550, true);
    view.setUint16(0x46, 1, true);
    view.setUint16(0x54, 224, true);
    view.setUint16(0x56, withRelocations ? 0x102 : 0x103, true);
    view.setUint16(opt, 0x10b, true);
    view.setUint32(opt + 16, ENTRY_RVA, true);
    view.setUint32(opt + 28, preferredBase, true);
    view.setUint32(opt + 32, 0x1000, true);
    view.setUint32(opt + 56, 0x2000, true);
    view.setUint32(opt + 60, 0x200, true);
    view.setUint32(opt + 92, 16, true);
    const section = opt + 224;
    bytes.set(new TextEncoder().encode('.text'), section);
    view.setUint32(section + 8, 0x200, true);
    view.setUint32(section + 12, 0x1000, true);
    view.setUint32(section + 16, 0x200, true);
    view.setUint32(section + 20, 0x200, true);
    view.setUint32(section + 36, 0x60000020, true);
    view.setUint32(0x204, preferredBase + 0x1120, true);
    if (withRelocations) {
        view.setUint32(opt + 136, 0x1100, true);
        view.setUint32(opt + 140, 12, true);
        view.setUint32(0x300, 0x1000, true);
        view.setUint32(0x304, 12, true);
        view.setUint16(0x308, 0x3004, true);
    }
    return bytes;
}

async function withLoader(run: (loader: PELoader, memory: DataView) => Promise<void>): Promise<void> {
    const memory = new Uint8Array(0x800000);
    const space = new AddressSpace(() => memory);
    const system = System.getInstance();
    const previous = system.process;
    system.process = { addressSpace: space } as typeof system.process;
    try {
        const loader = new PELoader(() => memory, new ThunkGenerator(), APIRegistry.getInstance());
        await run(loader, new DataView(memory.buffer));
    } finally {
        system.process = previous;
    }
}

test('loads and relocates an executable whose image base is zero', async () => {
    await withLoader(async (loader, memory) => {
        const result = await loader.loadExecutable(executable(0, true));
        expect(result.baseAddress).toBe(DEFAULT_BASE);
        expect(result.entryPoint).toBe(DEFAULT_BASE + ENTRY_RVA);
        expect(memory.getUint32(result.entryPoint + 4, true)).toBe(DEFAULT_BASE + 0x1120);
        expect(memory.getUint16(0, true)).toBe(0);
    });
});

test('keeps the preferred base of a fixed executable', async () => {
    await withLoader(async (loader, memory) => {
        const preferred = 0x00500000;
        const result = await loader.loadExecutable(executable(preferred, false));
        expect(result.baseAddress).toBe(preferred);
        expect(memory.getUint32(result.entryPoint + 4, true)).toBe(preferred + 0x1120);
    });
});

test('an executable for one processor only is bound to it', async () => {
    const { scheduler } = System.getInstance();
    setGuestProcessorCount(2);
    try {
        await withLoader(async loader => {
            await loader.loadExecutable(executable(DEFAULT_BASE, true));
            expect(scheduler.getProcessAffinity()).toBe(3);
            const bytes = executable(DEFAULT_BASE, true);
            bytes[0x57]! |= 0x40; // IMAGE_FILE_UP_SYSTEM_ONLY
            await loader.loadExecutable(bytes);
            expect(scheduler.getProcessAffinity()).toBe(1);
        });
    } finally {
        scheduler.reset();
        setGuestProcessorCount(1);
    }
});

test('rejects a zero-base executable without relocation data', async () => {
    await withLoader(async (loader, memory) => {
        await expect(loader.loadExecutable(executable(0, false))).rejects.toThrow(/zero image base without relocations/);
        expect(memory.getUint16(0, true)).toBe(0);
    });
});
