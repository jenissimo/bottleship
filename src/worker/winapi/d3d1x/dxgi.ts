import {
    adapterDescription, adapterDeviceId, adapterDriverVersion, adapterVendorId, adapterVideoMemory,
} from "../../backends/webgpu/shared/dx-adapter-identifier";
import { EmulatorConfig } from "../../core/emulator-config-manager";
import {
    ComObjects, E_INVALIDARG, E_NOINTERFACE, exported, readGuid, reading, storePointer, writableBytes, writing,
    type ComGuest, type ComMethods, type ComObject, type ComType,
} from "../com";
import { writeText, type SharedExports } from "../guest";
import { struct } from "../struct";
import * as Interfaces from "./interfaces";
import { closestMode, modeList, type DisplayMode, type Screen } from "./screen";

export const INVALID_CALL = 0x887a0001;
const NOT_FOUND = 0x887a0002, MORE_DATA = 0x887a0003, UNSUPPORTED = 0x887a0004;
const UNKNOWN_FORMAT = 0, B8G8R8A8_UNORM = 87;
/** What a monitor can show: 8 bits as RGBA or BGRA with and without sRGB, 10 bits, and half floats. */
const SCANOUT_FORMATS: readonly number[] = [28, 29, B8G8R8A8_UNORM, 91, 24, 10];
const PROGRESSIVE = 1, ROTATION_IDENTITY = 1, MWA_VALID = 7;
/** The versions of Direct3D 10. A program cannot ask for the others this way. */
const KNOWN_DEVICES: readonly string[] = [Interfaces.ID3D10Device.iids[0]!, Interfaces.ID3D10Device1.iids[0]!, Interfaces.IDXGIDevice.iids[0]!];

const MODE = struct({ width: "u32", height: "u32", refresh: "u32", refreshDenominator: "u32", format: "u32", scanlineOrder: "u32", scaling: "u32" })[4];
export const MODE_SIZE = MODE.size;
/** What follows the text of DXGI_ADAPTER_DESC. */
const ADAPTER_FIELDS = {
    vendor: "u32", device: "u32", subsystem: "u32", revision: "u32", videoMemory: "ptr", systemMemory: "ptr", sharedMemory: "ptr", luidLow: "u32", luidHigh: "u32",
} as const;
const ADAPTER = struct(ADAPTER_FIELDS), ADAPTER1 = struct({ ...ADAPTER_FIELDS, flags: "u32" });
const ADAPTER_TEXT = 128;
/** What follows the name of DXGI_OUTPUT_DESC. */
const OUTPUT = struct({ left: "u32", top: "u32", right: "u32", bottom: "u32", attached: "u32", rotation: "u32", monitor: "ptr" });
const OUTPUT_TEXT = 32;

/** DXGI_MODE_DESC, which the description of a swap chain starts with too. */
export function readMode(data: DataView, address: number): DisplayMode & { readonly format: number } {
    const at = (field: number) => data.getUint32(address + field, true);
    const denominator = at(MODE.refreshDenominator);
    return {
        width: at(MODE.width), height: at(MODE.height), format: at(MODE.format),
        refreshRate: denominator ? Math.round(at(MODE.refresh) / denominator) : 0,
    };
}

function writeMode(data: DataView, address: number, { width, height, refreshRate }: DisplayMode, format: number): void {
    const words = { width, height, refresh: refreshRate, refreshDenominator: 1, format, scanlineOrder: PROGRESSIVE, scaling: 0 };
    for (const [field, value] of Object.entries(words)) data.setUint32(address + MODE[field as keyof typeof words], value, true);
}

interface Payload {
    /** A factory has one adapter and that has one monitor. Both keep their addresses while the factory lives. */
    adapter?: DxgiObject;
    output?: DxgiObject;
    window?: number;
}
export type DxgiObject = ComObject<Payload>;
type NewSwapChain = (factory: DxgiObject, device: number, description: number, out: number) => number;

/** dxgi.dll for one program: the factory, the adapter and its monitor. The devices bring the interfaces that they have here themselves. */
export function createDxgi(guest: ComGuest, screen: Screen, refused: (message: string) => void, newSwapChain: NewSwapChain) {
    const { memory } = guest, { pointerSize } = memory;
    const com: ComObjects<Payload> = new ComObjects<Payload>(guest, ({ data }) => {
        if (data.adapter) com.drop(data.adapter);
        if (data.output) com.drop(data.output);
    }, refused);

    /** The one with the index that an Enum method gets, if there is one. */
    function enumerate(index: number, out: number, only: DxgiObject, withoutPlace: number): number {
        if (!out) return withoutPlace;
        storePointer(memory, out, 0);
        if (index) return NOT_FOUND;
        com.give(out, only);
        return 0;
    }

    function describeAdapter(out: number, layout: typeof ADAPTER | typeof ADAPTER1): number {
        if (!out) return E_INVALIDARG;
        const at = layout[pointerSize], fields = out + ADAPTER_TEXT * 2;
        writableBytes(memory, out, ADAPTER_TEXT * 2 + at.size).fill(0);
        writeText(memory, out, ADAPTER_TEXT, adapterDescription(), true);
        memory.setU32(fields + at.vendor, adapterVendorId());
        memory.setU32(fields + at.device, adapterDeviceId());
        memory.setU32(fields + at.revision, 1);
        memory.setPointer(fields + at.videoMemory, adapterVideoMemory());
        memory.setPointer(fields + at.sharedMemory, Math.floor(EmulatorConfig.getInstance().memory.ram / 2));
        memory.setU32(fields + at.luidLow, 1);
        return 0;
    }

    function define() {
        const output = com.define(Interfaces.IDXGIOutput, {
            GetParent: (self, iid, out) => com.query(self.parent!, iid, out),
            GetDesc(_self, out) {
                if (!out) return E_INVALIDARG;
                const at = OUTPUT[pointerSize], fields = out + OUTPUT_TEXT * 2, { width, height } = screen.mode();
                writableBytes(memory, out, OUTPUT_TEXT * 2 + at.size).fill(0);
                writeText(memory, out, OUTPUT_TEXT, screen.name, true);
                memory.setU32(fields + at.right, width);
                memory.setU32(fields + at.bottom, height);
                memory.setU32(fields + at.attached, 1);
                memory.setU32(fields + at.rotation, ROTATION_IDENTITY);
                memory.setPointer(fields + at.monitor, screen.monitor);
                return 0;
            },
            GetDisplayModeList(_self, format, _flags, count, out) {
                if (!count) return INVALID_CALL;
                const modes = SCANOUT_FORMATS.includes(format) ? modeList(screen) : [];
                const written = Math.min(writing(memory, count, 4).getUint32(count, true), modes.length);
                memory.setU32(count, out ? written : modes.length);
                if (!out) return 0;
                const data = writing(memory, out, written * MODE_SIZE);
                for (let i = 0; i < written; ++i) writeMode(data, out + i * MODE_SIZE, modes[i]!, format);
                return written < modes.length ? MORE_DATA : 0;
            },
            FindClosestMatchingMode(_self, wanted, out, device) {
                const data = reading(memory, wanted, MODE_SIZE), { format, ...mode } = readMode(data, wanted);
                const at = (field: number) => data.getUint32(wanted + field, true);
                if (!mode.width !== !mode.height || at(MODE.refresh) && !at(MODE.refreshDenominator) || format === UNKNOWN_FORMAT && !device) return INVALID_CALL;
                if (format !== UNKNOWN_FORMAT && !SCANOUT_FORMATS.includes(format)) return device ? INVALID_CALL : NOT_FOUND;
                writeMode(writing(memory, out, MODE_SIZE), out, closestMode(screen, mode), format || B8G8R8A8_UNORM);
                return 0;
            },
            WaitForVBlank: () => guest.park(screen.refresh().then(() => 0)),
        });
        const adapter = com.define(Interfaces.IDXGIAdapter1, {
            GetParent: (self, iid, out) => com.query(self.parent!, iid, out),
            EnumOutputs: (self, index, out) => enumerate(index, out, self.data.output!, E_INVALIDARG),
            GetDesc: (_self, out) => describeAdapter(out, ADAPTER),
            GetDesc1: (_self, out) => describeAdapter(out, ADAPTER1),
            CheckInterfaceSupport(_self, iid, version) {
                if (!KNOWN_DEVICES.includes(readGuid(memory, iid))) return UNSUPPORTED;
                if (version) writing(memory, version, 8).setBigUint64(version, adapterDriverVersion(), true);
                return 0;
            },
        });
        const enumAdapters = (self: DxgiObject, index: number, out: number) => enumerate(index, out, self.data.adapter!, INVALID_CALL);
        const factoryMethods = {
            GetParent(_self, _iid, out) {
                storePointer(memory, out, 0);
                return E_NOINTERFACE;
            },
            EnumAdapters: enumAdapters,
            MakeWindowAssociation(self, window, flags) {
                if (flags > MWA_VALID) return INVALID_CALL;
                self.data.window = window;
                return 0;
            },
            GetWindowAssociation(self, out) {
                if (!out) return INVALID_CALL;
                storePointer(memory, out, (self.data.window ?? 0) | 0);
                return 0;
            },
            CreateSwapChain: newSwapChain,
        } satisfies ComMethods<Payload>;
        return {
            output, adapter, factory: com.define(Interfaces.IDXGIFactory, factoryMethods),
            // Nothing changes about the adapters while a program runs.
            factory1: com.define(Interfaces.IDXGIFactory1, { ...factoryMethods, EnumAdapters1: enumAdapters, IsCurrent: () => 1 }),
        };
    }
    let defined: ReturnType<typeof define> | undefined;
    const types = () => defined ??= define();

    /** With one reference. */
    function createFactory(type: ComType): DxgiObject {
        const factory = com.create(type, {});
        const adapter = factory.data.adapter = com.create(types().adapter, {}, factory, true);
        adapter.data.output = com.create(types().output, {}, adapter, true);
        return factory;
    }
    /** The adapter that a device takes on its own, with one reference. It keeps its factory. */
    function defaultAdapter(): DxgiObject {
        const factory = createFactory(types().factory1), adapter = factory.data.adapter!;
        com.addRef(adapter);
        com.release(factory);
        return adapter;
    }
    const known = (address: number, type: "adapter" | "output") => {
        const object = com.get(address);
        return object?.refs && object.type === defined?.[type] ? object : undefined;
    };

    const creator = (type: "factory" | "factory1") => exported("pp:u", refused, (iid, out) => {
        const factory = createFactory(types()[type]);
        try {
            return com.query(factory, iid, out);
        } finally {
            com.release(factory);
        }
    });
    const exports: SharedExports<ComGuest> = { CreateDXGIFactory: creator("factory"), CreateDXGIFactory1: creator("factory1") };
    return { com, exports, defaultAdapter, known };
}
