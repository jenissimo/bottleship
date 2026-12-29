import type { D3D1xDeviceSource, D3D1xSink } from "../../backends/d3d1x/commands";
import { D3D1xPresenter } from "../../backends/d3d1x/presenter";
import { framePacer } from "../../core/frame-pacer";
import { Logger, LogCategory } from "../../core/logger";
import type { Process } from "../../core/process";
import { System } from "../../core/system";
import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { ComGuest32 } from "../com-guest32";
import { exports32 } from "../guest32";
import { createD3D1x } from "./d3d";
import { hostScreen } from "./host-screen";
import type { Screen } from "./screen";

const turn = (interval: number) => framePacer.tryReleasePresent(interval) ? undefined : framePacer.waitForPresentInterval(interval);

/** DXGI and Direct3D 10 and 11 for one i386 program, with the functions of each DLL by its name. */
export function direct3D32(process: Process, source: D3D1xSink | D3D1xDeviceSource, screen: Screen = hostScreen) {
    const guest = new ComGuest32(process, "d3d1x");
    const { stats, exports: tables } = createD3D1x(guest, source, screen, turn);
    const exports: Record<string, Record<string, ThunkImplementation>> = {};
    for (const [dll, table] of Object.entries(tables)) exports[dll.replace(".dll", "")] = exports32<ComGuest32>(table, guest);
    return { stats, exports };
}

/** The same on the canvas of the emulator. */
export function startDirect3D(process: Process) {
    const presenter = new D3D1xPresenter(System.getInstance());
    presenter.onFailure = error => Logger.error(LogCategory.COM, `Direct3D 10-11: ${error.message}`);
    const { stats, exports } = direct3D32(process, presenter);
    return { exports, status: () => ({ com: { ...stats }, gpu: presenter.getCounters() }), dispose: () => presenter.dispose() };
}
