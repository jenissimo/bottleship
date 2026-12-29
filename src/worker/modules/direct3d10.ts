/** d3d10.dll, d3d10_1.dll and d3d11.dll, for the 32-bit programs whose bundle asks for them. */
import { EmulatorConfig } from "../core/emulator-config-manager";
import { offerOptionalDlls } from "../core/hle-system-catalog";
import { Logger, LogCategory } from "../core/logger";
import type { IModule } from "../core/module";
import type { Process } from "../core/process";

/** The first Windows that had each of them. */
const SINCE: Readonly<Record<string, readonly [major: number, minor: number]>> = { d3d10: [6, 0], d3d10_1: [6, 0], d3d11: [6, 1] };

/** The code behind them is loaded for such a bundle only. They share their objects, which the first of the modules looks after. */
export function direct3D10Modules(): IModule[] {
    const modules = Object.keys(SINCE).map((name): IModule => ({ name, exports: {}, initialize() {} }));
    let process: Process, stop: (() => void) | undefined;
    const reset = () => {
        stop?.();
        stop = undefined;
        offerOptionalDlls([]);
        for (const module of modules) module.exports = {};
    };
    Object.assign(modules[0]!, {
        reset,
        initialize(owner: Process) { process = owner; },
        async prepareForBundle() {
            reset();
            const config = EmulatorConfig.getInstance();
            if (!config.direct3d10) return;
            const found = modules.filter(({ name }) => config.osAtLeast(...SINCE[name]!));
            if (found.length === 0) {
                Logger.warn(LogCategory.SYSTEM, "The bundle asks for Direct3D 10, but it reports a Windows older than Vista, and that has none");
                return;
            }
            const { startDirect3D } = await import("../winapi/d3d1x/d3d-guest32");
            const { dlls, dispose } = startDirect3D(process);
            stop = dispose;
            for (const module of found) process.dispatcher.registerModule(module.name, module.exports = dlls[module.name]!);
            offerOptionalDlls(found.map(({ name }) => name));
        },
    } satisfies Partial<IModule>);
    return modules;
}
