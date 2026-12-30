import type { D3D1xDeviceSource, D3D1xSink } from "../../backends/d3d1x/commands";
import type { System } from "../../core/system";
import { installWin64Audio } from "./audio";
import { installWin64Crypt32 } from "./crypt32";
import { hostScreen } from "../../winapi/d3d1x/host-screen";
import { installD3D1x } from "./d3d";
import { installWin64Desktop } from "./desktop";
import { installWin64Files } from "./files";
import { Win64Handles } from "./handles";
import { installWin64Imagehlp } from "./imagehlp";
import { installWin64Kernel } from "./kernel";
import type { Win64Machine } from "./machine";
import { installWin64Memory } from "./pages";
import { installWin64Modules } from "./modules";
import { Win64Threads } from "./threads";
import { installWin64Winsock } from "./winsock";

export function installWin64Runtime(machine: Win64Machine, system: System, screen: D3D1xSink | D3D1xDeviceSource,
    file: Uint8Array, path: string, wake: () => void) {
    const handles = new Win64Handles();
    const heap = installWin64Kernel(machine, system, handles);
    const threads = new Win64Threads(machine, handles, wake);
    const files = installWin64Files(machine, system, handles, threads.guest, installWin64Memory(machine, threads.guest));
    const network = installWin64Winsock(machine, system, threads.guest, handles, heap);
    installWin64Crypt32(machine, system, threads.guest, heap);
    const audio = installWin64Audio(machine, threads);
    const com = installD3D1x(machine.imports, machine.memory, screen, hostScreen, work => machine.suspendAsync(work));
    const desktop = installWin64Desktop(machine, system, threads.guest, heap);
    threads.onExit = desktop.endThread;
    let disposed = false;
    function dispose() {
        if (disposed) return;
        disposed = true;
        files.dispose();
        network.dispose();
        threads.dispose();
        audio.dispose();
        desktop.dispose();
        handles.dispose();
    }
    try {
        installWin64Imagehlp(machine, file, path, () => modules.loaded());
        // The synthetic PE export directories must see every module, including runtime-only imports.
        const modules = installWin64Modules(machine, file, path);
        return { handles, heap, threads, audio, com, desktop, modules, dispose, drainFiles: files.drain };
    } catch (error) {
        dispose();
        throw error;
    }
}
