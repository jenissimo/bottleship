/** d3d10.dll, d3d10_1.dll, d3d11.dll and dxgi.dll, for the 32-bit programs whose bundle asks for them. */
import { EmulatorConfig } from "../core/emulator-config-manager";
import { offerOptionalDlls } from "../core/hle-system-catalog";
import { Logger, LogCategory } from "../core/logger";
import type { IModule } from "../core/module";
import type { Process } from "../core/process";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import type { startDirect3D } from "../winapi/d3d1x/d3d-guest32";

type Direct3D = ReturnType<typeof startDirect3D>;
export type Direct3DStatus = ReturnType<Direct3D["status"]>;

/** The first Windows that had each of them. */
const SINCE: Readonly<Record<string, readonly [major: number, minor: number]>> = { d3d10: [6, 0], d3d10_1: [6, 0], d3d11: [6, 1], dxgi: [6, 0] };

/** The code behind the DLLs is loaded for such a bundle only. */
export class Direct3D10 implements IModule {
    readonly name = "d3d10";
    exports: Record<string, ThunkImplementation> = {};
    /** All four. The first one is this, and it looks after the objects that they share. */
    readonly dlls: readonly IModule[] = [this, ...["d3d10_1", "d3d11", "dxgi"].map((name): IModule => ({ name, exports: {}, initialize() {} }))];
    private process!: Process;
    private running?: Direct3D;

    initialize(process: Process): void { this.process = process; }
    status(): Direct3DStatus | undefined { return this.running?.status(); }

    reset(): void {
        this.running?.dispose();
        this.running = undefined;
        offerOptionalDlls([]);
        for (const dll of this.dlls) dll.exports = {};
    }

    async prepareForBundle(): Promise<void> {
        this.reset();
        const config = EmulatorConfig.getInstance();
        if (!config.direct3d10) return;
        const found = this.dlls.filter(({ name }) => config.osAtLeast(...SINCE[name]!));
        if (found.length === 0) {
            Logger.warn(LogCategory.SYSTEM, "The bundle asks for Direct3D 10, but it reports a Windows older than Vista, and that has none");
            return;
        }
        const { startDirect3D } = await import("../winapi/d3d1x/d3d-guest32");
        const { exports } = this.running = startDirect3D(this.process);
        for (const dll of found) this.process.dispatcher.registerModule(dll.name, dll.exports = exports[dll.name]!);
        offerOptionalDlls(found.map(({ name }) => name));
    }
}
