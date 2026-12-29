/**
 * Stable D3D8/D3D9 adapter identifier values shared across HLE modules.
 * RenderWare titles (GTA III) compare adapter identity across sessions when
 * validating install texture cache (CAPS.DAT / txd.*).
 */

import { Mem } from '../../../core/memory/mem-accessor';
import { Marshaler } from '../../../core/memory/marshaler';
import { EmulatorConfig } from '../../../core/emulator-config-manager';

export const D3DENUM_WHQL_LEVEL = 0x00000002;

/** NVIDIA — matches DXVK d3d9_adapter.cpp GetDriverDLL path. */
export const DEFAULT_VENDOR_ID = 0x10de;
/**
 * GA102 — the SAME card d3d9/caps.ts dumps its D3DCAPS9 from. Identifier and caps are
 * one answer to "what hardware is this", and an engine may combine them: a pair that
 * never shipped puts it in a state no real machine produced. An older DeviceId is not
 * the safe conservative choice it looks like — PoP:SoT clears its occlusion-capability
 * bit for any NVIDIA DeviceId <= 0x24f, a 2003 blacklist aimed at GeForce 2/3/4 that
 * NV40's numerically low 0x0040 fell into.
 *
 * DeviceId is a stable cache key for RenderWare titles (GTA III CAPS.DAT / txd.*);
 * changing it forces a one-time texture-cache rebuild, not a correctness break.
 */
export const DEFAULT_DEVICE_ID = 0x2204;
/** UMD file version 31.0.15.3699, packed as D3D9 does: (major<<16|minor, build<<16|rev). */
export const DEFAULT_DRIVER_VERSION = 0x001f0000000f0e73n;
export const DEFAULT_DRIVER_DLL = 'nvd3dum.dll';
export const DEFAULT_DEVICE_DESC = 'NVIDIA GeForce RTX 3090';

/**
 * Diagnostic override for the identity above (`setWorkerFlag('__d3d9AdapterId', {...})`).
 *
 * A title that ships a CARD DATABASE — most 2000s engines do — looks our VendorId/DeviceId
 * up in it and drops unknown hardware into a fallback tier, which is indistinguishable from
 * a bug in our caps: every quality list comes back at its minimum, or empty. So "what card
 * do we claim to be" is a variable worth A/B-ing, and there is no way to ask the question
 * without changing the answer. Unset in normal operation; the defaults above are what ships.
 */
interface AdapterIdentityOverride {
    vendorId?: number;
    deviceId?: number;
    description?: string;
    driver?: string;
}

function adapterOverride(): AdapterIdentityOverride | null {
    const v = (globalThis as { __d3d9AdapterId?: unknown }).__d3d9AdapterId;
    return v && typeof v === "object" ? v as AdapterIdentityOverride : null;
}

export function adapterVendorId(): number {
    const v = adapterOverride()?.vendorId;
    return typeof v === "number" ? v >>> 0 : EmulatorConfig.getInstance().graphicsAdapter?.vendorId ?? DEFAULT_VENDOR_ID;
}

export function adapterDeviceId(): number {
    const v = adapterOverride()?.deviceId;
    return typeof v === "number" ? v >>> 0 : EmulatorConfig.getInstance().graphicsAdapter?.deviceId ?? DEFAULT_DEVICE_ID;
}

export function adapterDescription(): string {
    const v = adapterOverride()?.description;
    return typeof v === "string" && v.length > 0 ? v : EmulatorConfig.getInstance().graphicsAdapter?.description ?? DEFAULT_DEVICE_DESC;
}

export function adapterDriverDll(): string {
    const v = adapterOverride()?.driver;
    return typeof v === "string" && v.length > 0 ? v : EmulatorConfig.getInstance().graphicsAdapter?.driver ?? DEFAULT_DRIVER_DLL;
}

export function adapterDriverVersion(): bigint {
    const version = EmulatorConfig.getInstance().graphicsAdapter?.driverVersion;
    return version ? version.reduce((packed, word) => (packed << 16n) | BigInt(word), 0n) : DEFAULT_DRIVER_VERSION;
}

/** What Direct3D 8 and 9 have for textures and DXGI calls the memory of the card. */
export const adapterVideoMemory = (): number => 256 * 1024 * 1024;

export const DDDEVICEIDENTIFIER6_SIZE = 1064;
export const D3DADAPTER_IDENTIFIER8_SIZE = 1068;

const D3DADAPTER_IDENTIFIER8_OFFSETS = {
    Driver: 0,
    Description: 512,
    DriverVersion: 1024,
    VendorId: 1032,
    DeviceId: 1036,
    SubSysId: 1040,
    Revision: 1044,
    DeviceIdentifier: 1048,
    WHQLLevel: 1064,
} as const;

export const D3DADAPTER_IDENTIFIER9_SIZE = 1100;

export const D3DADAPTER_IDENTIFIER9_OFFSETS = {
    Driver: 0,
    Description: 512,
    DeviceName: 1024,
    DriverVersion: 1056,
    VendorId: 1064,
    DeviceId: 1068,
    SubSysId: 1072,
    Revision: 1076,
    DeviceIdentifier: 1080,
    WHQLLevel: 1096,
} as const;

function writeStableAdapterIds(mem: Uint8Array, pIdentifier: number, offsets: {
    DriverVersion: number;
    VendorId: number;
    DeviceId: number;
    SubSysId: number;
    Revision: number;
    DeviceIdentifier: number;
    WHQLLevel: number;
}, flags: number): boolean {
    const version = adapterDriverVersion();
    if (
        !Mem.writeUint32(pIdentifier + offsets.DriverVersion, Number(version & 0xffffffffn)) ||
        !Mem.writeUint32(pIdentifier + offsets.DriverVersion + 4, Number(version >> 32n)) ||
        !Mem.writeUint32(pIdentifier + offsets.VendorId, adapterVendorId()) ||
        !Mem.writeUint32(pIdentifier + offsets.DeviceId, adapterDeviceId()) ||
        !Mem.writeUint32(pIdentifier + offsets.SubSysId, 0) ||
        !Mem.writeUint32(pIdentifier + offsets.Revision, 1)
    ) {
        return false;
    }

    const identity = EmulatorConfig.getInstance().graphicsAdapter;
    if (identity) {
        // Stable opaque GUID: PCI identity + driver version in a BottleShip namespace.
        const words = [adapterVendorId(), adapterDeviceId(), ...identity.driverVersion, 0x4757, 0x3142];
        for (let i = 0; i < words.length; i++) {
            if (!Mem.writeUint16(pIdentifier + offsets.DeviceIdentifier + i * 2, words[i])) return false;
        }
    } else {
        for (let i = 0; i < 16; i++) {
            if (!Mem.writeUint8(pIdentifier + offsets.DeviceIdentifier + i, i)) return false;
        }
    }

    if (flags & D3DENUM_WHQL_LEVEL) {
        if (!Mem.writeUint32(pIdentifier + offsets.WHQLLevel, 0)) {
            return false;
        }
    }

    return true;
}

export function writeAdapterIdentifier8(mem: Uint8Array, pIdentifier: number, flags: number): boolean {
    if (Mem.writeBytes(pIdentifier, new Uint8Array(D3DADAPTER_IDENTIFIER8_SIZE)) !== D3DADAPTER_IDENTIFIER8_SIZE) {
        return false;
    }

    Marshaler.writeString(mem, pIdentifier + D3DADAPTER_IDENTIFIER8_OFFSETS.Driver, adapterDriverDll(), 512);
    Marshaler.writeString(mem, pIdentifier + D3DADAPTER_IDENTIFIER8_OFFSETS.Description, adapterDescription(), 512);

    return writeStableAdapterIds(mem, pIdentifier, D3DADAPTER_IDENTIFIER8_OFFSETS, flags);
}

/** DirectDraw 4 has the DX6 layout without the trailing WHQL field. */
export function writeAdapterIdentifier6(mem: Uint8Array, pIdentifier: number): boolean {
    if (Mem.writeBytes(pIdentifier, new Uint8Array(DDDEVICEIDENTIFIER6_SIZE)) !== DDDEVICEIDENTIFIER6_SIZE) return false;
    Marshaler.writeString(mem, pIdentifier, adapterDriverDll(), 512);
    Marshaler.writeString(mem, pIdentifier + 512, adapterDescription(), 512);
    return writeStableAdapterIds(mem, pIdentifier, D3DADAPTER_IDENTIFIER8_OFFSETS, 0);
}

export function writeAdapterIdentifier9(mem: Uint8Array, pIdentifier: number, flags: number): boolean {
    if (Mem.writeBytes(pIdentifier, new Uint8Array(D3DADAPTER_IDENTIFIER9_SIZE)) !== D3DADAPTER_IDENTIFIER9_SIZE) {
        return false;
    }

    Marshaler.writeString(mem, pIdentifier + D3DADAPTER_IDENTIFIER9_OFFSETS.Driver, adapterDriverDll(), 512);
    Marshaler.writeString(mem, pIdentifier + D3DADAPTER_IDENTIFIER9_OFFSETS.Description, adapterDescription(), 512);
    Marshaler.writeString(mem, pIdentifier + D3DADAPTER_IDENTIFIER9_OFFSETS.DeviceName, '\\\\.\\DISPLAY1', 32);

    return writeStableAdapterIds(mem, pIdentifier, D3DADAPTER_IDENTIFIER9_OFFSETS, flags);
}
