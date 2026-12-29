/**
 * D3D8 Factory — Direct3DCreate8 and IDirect3D8 methods.
 */

import { ThunkImplementation } from '../../core/thunking/thunk-dispatcher';
import { Logger, LogCategory } from '../../core/logger';
import { resolveWindowedBackBufferExtent } from '../../runtime/windowing/fullscreen-window';
import { System } from '../../core/system';
import { WebGPUBackend } from '../../backends/webgpu/webgpu-backend';
import { FFPRenderer } from '../../backends/webgpu/shared';
import { D3D8DeviceAdapter } from '../../backends/webgpu/d3d8/d3d8-device-adapter';
import { getVTables, createComObject, devices, deviceCreationParams, deviceWindowed, resourceToDevice } from './shared-state';
import { bindAutoDepthStencil, publishCreateDeviceHostView, resizeFullscreenDeviceWindow } from './device-lifecycle';
import { EmulatorConfig } from '../../core/emulator-config-manager';
import {
    checkD3D8DeviceFormat,
    checkD3D8DeviceMultiSampleType,
    checkD3D8DeviceType,
    checkD3D8DepthStencilMatch,
} from './format-support';
import { Mem } from '../../core/memory/mem-accessor';
import { writeDeviceCaps8 } from './caps';
import { logDxCheckDeviceFormat, setDxCheckFormatVerboseLogging } from '../../backends/webgpu/shared/dx-format-check-log';
import {
    adapterDeviceId,
    adapterVendorId,
    writeAdapterIdentifier8,
} from '../../backends/webgpu/shared/dx-adapter-identifier';
import { registerLossTrackedDevice } from '../../core/gpu/gpu-device-loss-contract';
import { D3DERR_NOTAVAILABLE } from '../../backends/webgpu/shared/dx-format-support';
import { applyD3dCreateDeviceFpuMode } from '../../core/fpu-helper';
import { PRIMARY_HMONITOR } from '../user32/monitor';
import { D3D8TwinArena } from '../../backends/webgpu/d3d8/d3d8-twin-arena';
import type { SplitDispatcher } from '../../render/split/types';
import { attachD3D8Split, d3d8SplitWanted, splitBindD3D8DevicePointer, splitFrontExecutor } from './split';
import { acquireD3D8RenderClient, d3d8SplitWorkerWanted } from '../../render/d3d8-render-client';
import type { RenderHandlerSource } from '../../render/split/render-client';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;

// D3DFORMAT (d3d8types.h)
const D3DFMT_A8R8G8B8 = 21;
const D3DFMT_X8R8G8B8 = 22;
const D3DFMT_R5G6B5 = 23;

// Display formats a D3D8 HAL adapter reports modes for, in driver-typical order
// (16bpp first, then 32bpp). NetImmerse/Gamebryo (Morrowind launcher) enumerates the
// flat mode list and filters by D3DDISPLAYMODE.Format bit-depth; reporting only 32bpp
// leaves its 16bpp NiTArray empty → uiMaxSize>0 assert. D3D8's EnumAdapterModes (unlike
// D3D9's) has NO Format parameter, so the per-format modes must be flattened into one list.
const D3D8_DISPLAY_FORMATS = [D3DFMT_R5G6B5, D3DFMT_X8R8G8B8];

const bppForD3D8Format = (format: number): number | null => {
    switch (format) {
        case D3DFMT_X8R8G8B8:
        case D3DFMT_A8R8G8B8:
            return 32;
        case D3DFMT_R5G6B5:
            return 16;
        default:
            return null;
    }
};

const d3d8FormatForBpp = (bpp: number): number =>
    bpp <= 16 ? D3DFMT_R5G6B5 : D3DFMT_X8R8G8B8;

type D3D8Mode = { width: number; height: number; refreshRate: number; format: number };

let loggedD3D8AdapterIdentifier = false;

export function createFactoryExports(): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};

    // HRESULT ValidateVertexShader(DWORD* pVertexShader, DWORD* pVertexDecl,
    //   const D3DCAPS8* pCaps, BOOL ReturnError, char** ppErrorString)
    // HRESULT ValidatePixelShader(DWORD* pPixelShader, const D3DCAPS8* pCaps,
    //   BOOL ReturnError, char** ppErrorString)
    //
    // Runtime-side (not driver) shader-bytecode validators exported by d3d8.dll.
    // The real functions parse the token stream against the caps and return D3D_OK
    // when the shader is well-formed. Our shader translator accepts any vs_1_1/ps_1_x
    // stream the game hands to Create*Shader, so from the app's contract the shader is
    // always "valid" here — mirror that by returning D3D_OK. On success the reference
    // runtime leaves no error text, so NULL out the optional out-pointer (games LocalFree
    // it; LocalFree(NULL) is a well-defined no-op) to avoid handing back an uninit pointer.
    const clearErrorString = (ppErrorString: number): void => {
        if (ppErrorString) Mem.writeUint32(ppErrorString, 0);
    };

    exports['ValidateVertexShader'] = (_ctx, _mem, args) => {
        clearErrorString(args[4]);
        return D3D_OK;
    };

    exports['ValidatePixelShader'] = (_ctx, _mem, args) => {
        clearErrorString(args[3]);
        return D3D_OK;
    };

    exports['Direct3DCreate8'] = (ctx, mem, args) => {
        const sdkVersion = args[0];
        Logger.log(LogCategory.SYSTEM, `Direct3DCreate8(SDK=0x${sdkVersion.toString(16)})`);

        try {
            const vtables = getVTables();
            const vtableAddr = vtables['IDirect3D8']?.address;
            if (!vtableAddr) {
                Logger.error(LogCategory.SYSTEM, 'IDirect3D8 vtable not found!');
                return 0;
            }
            const d3dPtr = createComObject(vtableAddr);
            Logger.log(LogCategory.SYSTEM, `Direct3DCreate8 -> 0x${d3dPtr.toString(16)}`);
            return d3dPtr;
        } catch (error) {
            Logger.error(LogCategory.SYSTEM, `Direct3DCreate8 failed: ${error}`);
            return 0;
        }
    };

    // IDirect3D8 enumeration methods

    exports['IDirect3D8_GetAdapterCount'] = (_ctx, _mem, _args) => 1;

    exports['IDirect3D8_GetAdapterIdentifier'] = (_ctx, mem, args) => {
        const adapter = args[1];
        const flags = args[2];
        const pIdentifier = args[3];
        if (adapter !== 0 || !pIdentifier) return D3DERR_INVALIDCALL;

        if (!loggedD3D8AdapterIdentifier) {
            loggedD3D8AdapterIdentifier = true;
            Logger.log(
                LogCategory.D3D9,
                `D3D8 GetAdapterIdentifier: VendorId=0x${adapterVendorId().toString(16)} ` +
                    `DeviceId=0x${adapterDeviceId().toString(16)} (GTA3 cache key)`,
            );
        }
        return writeAdapterIdentifier8(mem, pIdentifier, flags) ? D3D_OK : D3DERR_INVALIDCALL;
    };

    exports['IDirect3D8_GetAdapterDisplayMode'] = (_ctx, _mem, args) => {
        const pMode = args[2]; // D3DDISPLAYMODE*
        if (!pMode) return D3DERR_INVALIDCALL;

        // The adapter's CURRENT mode — after a mode-set that mode, not the boot desktop
        // (see IDirect3D9_GetAdapterDisplayMode).
        const cfg = EmulatorConfig.getInstance().screenResolution;
        const current = System.getInstance().emulatedDisplayMode;
        const width = current?.width || cfg.width || 800;
        const height = current?.height || cfg.height || 600;
        const refreshRate = current?.refreshRate || cfg.refreshRate || 60;

        const ok =
            Mem.writeUint32(pMode + 0, width) &&
            Mem.writeUint32(pMode + 4, height) &&
            Mem.writeUint32(pMode + 8, refreshRate) &&
            Mem.writeUint32(pMode + 12, d3d8FormatForBpp(current?.bpp || cfg.bpp));
        return ok ? D3D_OK : D3DERR_INVALIDCALL;
    };

    exports['IDirect3D8_GetDeviceCaps'] = (_ctx, mem, args) => {
        const pCaps = args[3]; // D3DCAPS8*
        return writeDeviceCaps8(pCaps, mem) ? D3D_OK : D3DERR_INVALIDCALL;
    };

    exports['IDirect3D8_CheckDeviceType'] = (_ctx, _mem, args) =>
        checkD3D8DeviceType(args[1], args[2], args[3], args[4], args[5]);
    exports['IDirect3D8_CheckDeviceFormat'] = (_ctx, _mem, args) => {
        const adapterFormat = args[3];
        const usage = args[4];
        const rType = args[5];
        const checkFormat = args[6];
        const hr = checkD3D8DeviceFormat(args[1], args[2], adapterFormat, usage, rType, checkFormat);
        logDxCheckDeviceFormat("D3D8", adapterFormat, usage, rType, checkFormat, hr);
        return hr;
    };
    exports['IDirect3D8_CheckDeviceMultiSampleType'] = (_ctx, _mem, args) =>
        checkD3D8DeviceMultiSampleType(args[1], args[2], args[3], args[4], args[5]);
    exports['IDirect3D8_CheckDepthStencilMatch'] = (_ctx, _mem, args) =>
        checkD3D8DepthStencilMatch(args[1], args[2], args[3], args[4], args[5]);
    // Build the flat D3D8 adapter-mode list from EmulatorConfig.supportedResolutions
    // (the same source DDraw EnumDisplayModes uses). D3D8's GetAdapterModeCount/
    // EnumAdapterModes have no Format parameter, so every supported display format's
    // modes are concatenated into one list and the app filters by Format.
    // Each format gets ≥2 modes — NetImmerse (and similar engines) iterate with
    // modes[i+1] comparisons and OOB-crash on a single-entry array per bit depth.
    const buildModesForFormat = (format: number): D3D8Mode[] => {
        const bpp = bppForD3D8Format(format);
        if (bpp === null) return [];

        const emulatorConfig = EmulatorConfig.getInstance();
        const seen = new Set<string>();
        const modes: D3D8Mode[] = [];
        for (const m of emulatorConfig.supportedResolutions) {
            if (m.bpp !== bpp) continue;
            if (m.width < 640 || m.height < 480) continue;
            const refreshRate = m.refreshRate || 60;
            const key = `${m.width}x${m.height}@${refreshRate}`;
            if (seen.has(key)) continue;
            seen.add(key);
            modes.push({ width: m.width, height: m.height, refreshRate, format });
        }
        // Guarantee ≥2 modes per format (game OOB-crashes with only 1).
        if (modes.length === 0) {
            modes.push(
                { width: 640, height: 480, refreshRate: 60, format },
                { width: 800, height: 600, refreshRate: 60, format },
            );
        } else if (modes.length === 1) {
            const only = modes[0];
            const fallback = only.width === 640 && only.height === 480
                ? { width: 800, height: 600, refreshRate: 60, format }
                : { width: 640, height: 480, refreshRate: 60, format };
            modes.push(fallback);
        }
        return modes;
    };

    const getD3D8Modes = (): D3D8Mode[] =>
        D3D8_DISPLAY_FORMATS.flatMap(buildModesForFormat);

    exports['IDirect3D8_GetAdapterModeCount'] = () => getD3D8Modes().length;
    exports['IDirect3D8_RegisterSoftwareDevice'] = () => D3D_OK;
    exports['IDirect3D8_GetAdapterMonitor'] = () => PRIMARY_HMONITOR;

    exports['IDirect3D8_EnumAdapterModes'] = (_ctx, _mem, args) => {
        const modeIdx = args[2];
        const pMode = args[3];
        if (!pMode) return D3DERR_INVALIDCALL;

        const modes = getD3D8Modes();
        // Out of range MUST fail: an app is entitled to enumerate until D3D8 refuses
        // rather than call GetAdapterModeCount first, and answering D3D_OK with the
        // last mode forever is an infinite loop it can never leave. Matches d3d9's.
        const mode = modes[modeIdx];
        if (!mode) return D3DERR_INVALIDCALL;

        const ok =
            Mem.writeUint32(pMode + 0, mode.width) &&
            Mem.writeUint32(pMode + 4, mode.height) &&
            Mem.writeUint32(pMode + 8, mode.refreshRate || 60) &&
            Mem.writeUint32(pMode + 12, mode.format);
        return ok ? D3D_OK : D3DERR_INVALIDCALL;
    };

    // CreateDevice — the big one
    exports['IDirect3D8_CreateDevice'] = async (_ctx, mem, args) => {
        const pD3D8 = args[0];
        const Adapter = args[1];
        const DeviceType = args[2];
        const hFocusWindow = args[3];
        const BehaviorFlags = args[4];
        const pPresParams = args[5];
        const ppDevice = args[6];

        Logger.log(LogCategory.SYSTEM, `IDirect3D8_CreateDevice(Adapter=${Adapter}, Type=${DeviceType}, Flags=0x${BehaviorFlags.toString(16)})`);

        try {
            const system = System.getInstance();
            const process = system.process;

            // Same documented side effect as D3D9: single precision, exceptions
            // masked, unless D3DCREATE_FPU_PRESERVE was passed.
            const fpuControlWord = applyD3dCreateDeviceFpuMode(process?.v86, BehaviorFlags);
            if (fpuControlWord !== null) {
                Logger.log(LogCategory.SYSTEM,
                    `CreateDevice: x87 control word -> 0x${fpuControlWord.toString(16)} (single precision)`);
            }
            if (!process || !process.canvas) {
                Logger.error(LogCategory.SYSTEM, 'D3D8 CreateDevice: no process/canvas');
                return D3DERR_INVALIDCALL;
            }

            // Read presentation parameters
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            // A windowed device may leave a back-buffer dimension zero: the client area of
            // the device window (hDeviceWindow @ +24, else the focus window; Windowed @ +28).
            resolveWindowedBackBufferExtent(
                mem, pPresParams, (view.getUint32(pPresParams + 24, true) || hFocusWindow) >>> 0,
                view.getUint32(pPresParams + 28, true) === 0, 'D3D8 CreateDevice', LogCategory.SYSTEM);
            const bbWidth = view.getUint32(pPresParams + 0, true) || 800;
            const bbHeight = view.getUint32(pPresParams + 4, true) || 600;

            const enableAutoDepthStencil = view.getUint32(pPresParams + 32, true);
            const autoDepthStencilFormat = view.getUint32(pPresParams + 36, true);
            Logger.log(LogCategory.SYSTEM, `D3D8 CreateDevice: ${bbWidth}x${bbHeight} depthStencil=${enableAutoDepthStencil} fmt=${autoDepthStencilFormat}`);

            // Get or create WebGPU backend
            let backend = system.services.render.getBackend() as WebGPUBackend | null;
            if (!WebGPUBackend.supports(backend)) {
                backend = new WebGPUBackend();
                await backend.initialize(process.canvas);
                system.services.render.setBackend(backend);
            }

            // Split D3D8: the device the guest calls never touches the GPU; a render twin with
            // its own executor and arena replays everything it is asked, from here on.
            const dispatcher = process.dispatcher as unknown as SplitDispatcher | undefined;
            let device: D3D8DeviceAdapter;
            const remote = d3d8SplitWanted() && dispatcher && d3d8SplitWorkerWanted()
                ? await acquireD3D8RenderClient(dispatcher as unknown as RenderHandlerSource) : null;
            if (d3d8SplitWanted() && dispatcher && (backend.kind !== "webgl2" || remote)) {
                device = new D3D8DeviceAdapter(splitFrontExecutor(), bbWidth, bbHeight, backend, "front");
                if (!remote || !attachD3D8Split(device, null, dispatcher, remote)) {
                    const twin = new D3D8DeviceAdapter(new FFPRenderer(backend), bbWidth, bbHeight, backend, "render");
                    twin.useTwinArena(new D3D8TwinArena());
                    attachD3D8Split(device, twin, dispatcher);
                }
            } else {
                // Get or create FFP renderer (shared with DDraw)
                let renderer: InstanceType<typeof FFPRenderer>;
                const ddrawModule = process.getModule?.("ddraw") as any;
                const existingExecutor = ddrawModule?.context?.executor;
                if (existingExecutor) {
                    renderer = existingExecutor;
                    Logger.log(LogCategory.SYSTEM, 'D3D8: sharing DDraw executor');
                } else {
                    renderer = new FFPRenderer(backend);
                    Logger.log(LogCategory.SYSTEM, 'D3D8: created new FFPRenderer');
                }
                device = new D3D8DeviceAdapter(renderer, bbWidth, bbHeight, backend);
            }

            // Honor the requested back-buffer MSAA (D3DPRESENT_PARAMETERS.MultiSampleType @ +16):
            // fold it into the executor's effective sample count so in-engine AA works.
            if (!device.applyPresentMultiSampleType(view.getUint32(pPresParams + 16, true))) {
                Logger.warn(LogCategory.SYSTEM, 'D3D8 CreateDevice: requested multisample type is not backed by WebGPU');
                return D3DERR_NOTAVAILABLE;
            }

            // The swap interval the app asked for (FullScreen_PresentationInterval @ +48).
            // D3DCAPS8.PresentationIntervals advertises IMMEDIATE|ONE, so Present must honor it.
            device.setPresentationInterval(view.getUint32(pPresParams + 48, true));

            // Resize canvas to match backbuffer (like DDraw SetDisplayMode does). Only a
            // FULLSCREEN device is a mode-set — a windowed backbuffer lives inside the
            // desktop and must not become SM_CXSCREEN. (Windowed @ +28 in d3d8.)
            publishCreateDeviceHostView(view, pPresParams, bbWidth, bbHeight);

            // FULLSCREEN device: also resize the focus/device window's tracked client rect to
            // the back-buffer size, like real D3D8 does. Apps GetClientRect() the now-fullscreen
            // window and size their render targets to it (GTA III's RenderWare camera raster
            // requires clientRect >= cameraSize, else CreateCamera fails -> startup exit).
            // See resizeFullscreenDeviceWindow() for the full rationale.
            const windowedFlag = view.getUint32(pPresParams + 28, true);
            if (!windowedFlag) {
                const hDeviceWindow = view.getUint32(pPresParams + 24, true) || hFocusWindow;
                resizeFullscreenDeviceWindow(hDeviceWindow >>> 0, bbWidth, bbHeight);
            }

            // Create COM object
            const vtables = getVTables();
            const vtableAddr = vtables['IDirect3DDevice8']?.address;
            if (!vtableAddr) {
                Logger.error(LogCategory.SYSTEM, 'IDirect3DDevice8 vtable not found!');
                return D3DERR_INVALIDCALL;
            }

            const devicePtr = createComObject(vtableAddr);
            devices.set(devicePtr, device);
            splitBindD3D8DevicePointer(device, devicePtr);
            registerLossTrackedDevice(devicePtr);
            // The cursor kind depends on it, and a device that never Resets would otherwise
            // be read as fullscreen.
            deviceWindowed.set(devicePtr, !!windowedFlag);
            device.setWindowed(!!windowedFlag);
            device.setPresentWindow(view.getUint32(pPresParams + 24, true) || hFocusWindow);
            // Remembered for GetCreationParameters (faithful echo of the game's own flags).
            deviceCreationParams.set(devicePtr, {
                adapter: Adapter,
                deviceType: DeviceType,
                hFocusWindow,
                behaviorFlags: BehaviorFlags,
            });

            if (ppDevice) {
                view.setUint32(ppDevice, devicePtr, true);
            }

            bindAutoDepthStencil(devicePtr, mem, pPresParams);

            // Console API: d3d8DiagDraws(N) logs N draw calls with texture/filter/vertex info
            (globalThis as any).d3d8DiagDraws = (n: number) => device.enableDrawDiag(n);
            (globalThis as any).d3d8LogCheckFormat = (on = true) => setDxCheckFormatVerboseLogging(!!on);

            Logger.log(LogCategory.SYSTEM, `D3D8 CreateDevice -> 0x${devicePtr.toString(16)}`);
            Logger.log(LogCategory.SYSTEM, `[D3D8] Console API: d3d8DiagDraws(N) — log N draw calls; d3d8LogCheckFormat(true) — verbose CheckDeviceFormat`);
            return D3D_OK;
        } catch (error) {
            Logger.error(LogCategory.SYSTEM, `D3D8 CreateDevice failed: ${error}`);
            return D3DERR_INVALIDCALL;
        }
    };

    return exports;
}
