/**
 * XAudio2_7.dll, a COM server without functions of its own: XAudio2Create is inline code of XAudio2.h that asks
 * CoCreateInstance for the class. The engine has no audio device, the state of a PC without a sound card, which programs
 * have to handle: GetDeviceCount says 0 and no mastering voice can be made, so there are no voices either.
 */

import type { IModule } from "../core/module";
import type { Process } from "../core/process";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { BaseComObject, ComObjectFactory } from "../core/com/base-com-object";
import { InterfaceRegistry } from "../core/com/interface-registry";
import { HleComServer } from "../core/com/hle-com-server";
import { readGuidFromMem } from "../core/com/typelib/typelib-types";
import { SystemResourceProvider } from "../core/resources/system-resource-provider";
import { createVTablesFromDescriptor, type VTableInfo } from "../api/adapters/module-adapter";
import { IXAudio2, xaudio2_7Module } from "../api/xaudio2_7.api";
import { isValidAddress } from "../core/memory/address-guard";
import { Mem } from "../core/memory/mem-accessor";

const S_OK = 0, E_POINTER = 0x80004003;
const XAUDIO2_E_INVALID_CALL = 0x88960001;
const CLSID_XAUDIO2 = "5a508685-a254-4fba-9b82-9a24b00306af";
const SIZEOF_PERFORMANCE_DATA = 64;

class XAudio2Engine extends BaseComObject {
    constructor(table: number) { super(IXAudio2.iid!, table); }
    protected destroy(): void {}
}

export class XAudio2_7 implements IModule {
    name = "xaudio2_7";
    exports: Record<string, ThunkImplementation> = {};
    private process!: Process;
    private tables: Record<string, VTableInfo> = {};
    private server!: HleComServer;

    get vtables(): Record<string, VTableInfo> { return this.tables; }

    initialize(process: Process): void {
        this.process = process;
        InterfaceRegistry.getInstance().registerFromModuleDescriptor(xaudio2_7Module);
        this.recreateVTables();
        ComObjectFactory.register(IXAudio2.iid!, XAudio2Engine);
        this.server = new HleComServer(process, xaudio2_7Module, () => this.tables, [{ clsid: CLSID_XAUDIO2, interfaces: ["IXAudio2"] }]);
        this.server.install(this.exports);
        this.installEngine();
    }

    reset(): void { this.server?.reset(); }
    recreateVTables(): void { this.tables = createVTablesFromDescriptor(this.process, xaudio2_7Module); }
    reregisterExports(process: Process): void { this.process = process; }

    private installEngine(): void {
        const engine = (address: number): XAudio2Engine | null => {
            const object = SystemResourceProvider.getInstance().getComObjectByAddress(address >>> 0);
            return object instanceof XAudio2Engine ? object : null;
        };
        const ok: ThunkImplementation = () => S_OK;
        const refused: ThunkImplementation = () => XAUDIO2_E_INVALID_CALL;
        this.exports["IXAudio2_QueryInterface"] = (_ctx, mem, args) => {
            const object = engine(args[0]!), out = args[2]! >>> 0;
            if (!object || !isValidAddress(mem, out, 4, "rw")) return E_POINTER;
            return object.queryInterface(readGuidFromMem(mem, args[1]! >>> 0), out, mem);
        };
        this.exports["IXAudio2_AddRef"] = (_ctx, _mem, args) => engine(args[0]!)?.addRef() ?? 0;
        this.exports["IXAudio2_Release"] = (_ctx, _mem, args) => engine(args[0]!)?.release() ?? 0;
        this.exports["IXAudio2_GetDeviceCount"] = (_ctx, mem, args) => {
            const out = args[1]! >>> 0;
            if (!isValidAddress(mem, out, 4, "rw")) return E_POINTER;
            Mem.writeUint32(out, 0);
            return S_OK;
        };
        // Every index is past the last device. The outputs stay as they are, as with the DLL.
        this.exports["IXAudio2_GetDeviceDetails"] = refused;
        this.exports["IXAudio2_CreateMasteringVoice"] = refused;
        // The DLL has no check for a missing mastering voice and faults; the documentation promises this error.
        this.exports["IXAudio2_CreateSourceVoice"] = refused;
        this.exports["IXAudio2_CreateSubmixVoice"] = refused;
        this.exports["IXAudio2_Initialize"] = ok;
        // Engine callbacks come from the processing of a device, so none is ever due.
        this.exports["IXAudio2_RegisterForCallbacks"] = ok;
        this.exports["IXAudio2_UnregisterForCallbacks"] = ok;
        this.exports["IXAudio2_StartEngine"] = ok;
        this.exports["IXAudio2_StopEngine"] = ok;
        this.exports["IXAudio2_CommitChanges"] = ok;
        this.exports["IXAudio2_SetDebugConfiguration"] = ok;
        this.exports["IXAudio2_GetPerformanceData"] = (_ctx, mem, args) => {
            const out = args[1]! >>> 0;
            if (isValidAddress(mem, out, SIZEOF_PERFORMANCE_DATA, "rw")) for (let at = 0; at < SIZEOF_PERFORMANCE_DATA; at += 4) Mem.writeUint32(out + at, 0);
            return 0;
        };
    }
}