import { IModule } from '../../core/module';
import { Process } from '../../core/process';
import { ThunkImplementation } from '../../core/thunking/thunk-dispatcher';
import { Logger, LogCategory } from '../../core/logger';
import type { LoadedPEModule } from '../../core/module-registry';
import { createGalaxyContext, type GalaxyContext } from './context';
import { createGalaxyHandlers } from './handlers';
import { patchGalaxyNativeModule, shouldPatchGalaxyNative } from './native-patch';
import { handleAudioEnded, resetGalaxyPlayback } from './playback';
import { probeGalaxyMixerKernels } from './mixer-probe';
import { createGogGalaxyExports, resetGogGalaxyState, selectGogGalaxyRelease } from './gog-sdk';
import { readExportNameDirectory } from '../../core/pe-export-names';
import { readPeFixedFileVersion } from '../../core/pe-version';
import { assignStubsOnce } from '../../core/thunking/stub-merge';
import { replacePackage } from '../../core/hle-system-catalog';

export class Galaxy implements IModule {
    name = 'galaxy';
    exports: Record<string, ThunkImplementation> = {};
    private ctx!: GalaxyContext;

    getContext(): GalaxyContext {
        return this.ctx;
    }

    initialize(process: Process): void {
        this.ctx = createGalaxyContext(process);
        this.exports = createGalaxyHandlers(this.ctx);
        // GOG's Galaxy.dll shares this basename with Unreal's audio Galaxy.dll. The two
        // export sets are disjoint (mangled MSVC names vs plain C), and this merge is what
        // KEEPS that true: a name claimed twice is reported instead of silently overwritten.
        assignStubsOnce(this.exports, createGogGalaxyExports(process), 'galaxy(gog-sdk)');
        Logger.log(LogCategory.SYSTEM, `[Galaxy] module initialized (${Object.keys(this.exports).length} handlers)`);
    }

    reset(): void {
        resetGalaxyPlayback();
        resetGogGalaxyState();
        replacePackage(this.name, false);
        // Handlers close over the ctx object — mutate in place, do not replace.
        const process = this.ctx.process;
        Object.assign(this.ctx, createGalaxyContext(process));
    }

    /** The GOG SDK moves vtable slots between releases, so the shipped DLL decides the layouts. */
    async prepareForBundle(): Promise<void> {
        replacePackage(this.name, false);
        const shipped = await this.ctx.process.loader.readShippedDll('galaxy');
        if (!shipped) return;
        // Unreal's audio Galaxy.dll has the same name and none of these interfaces.
        const directory = readExportNameDirectory(shipped.image);
        if (!directory || ![...directory.names.values()].some((name) => name.includes('@api@galaxy@@'))) return;
        selectGogGalaxyRelease({ version: readPeFixedFileVersion(shipped.image), linked: directory.timeDateStamp }, shipped.path);
        // A program that loads it with LoadLibrary gets the same replacement as one that imports it.
        replacePackage(this.name, true);
    }

    /** Called from pe-loader after native Galaxy.dll is registered. */
    static onNativeModuleLoaded(process: Process, module: LoadedPEModule): boolean {
        const inst = process.getModule('galaxy') as Galaxy | undefined;
        if (!inst) return false;
        const ctx = inst.getContext();
        if (!shouldPatchGalaxyNative(module)) return false;
        patchGalaxyNativeModule(process, module, ctx, inst.exports);
        return true;
    }

    handleAudioEnded(id: number): void {
        handleAudioEnded(id);
        for (const entry of this.ctx.sounds.values()) {
            if (entry.audioId === id) entry.isPlaying = false;
        }
    }

    /** Manual mixer kernel probe (also runs automatically from HLE Update). */
    probeMixer() {
        const mod = this.ctx.galaxyModule;
        const profile = this.ctx.activeProfile;
        if (!mod || !profile) return null;
        const probe = probeGalaxyMixerKernels(mod, profile);
        if (probe) {
            this.ctx.mixerProbe = probe;
            if (this.ctx.patchStats) this.ctx.patchStats.mixerProbe = probe;
        }
        return probe ?? this.ctx.mixerProbe;
    }

    getPatchStats() {
        return this.ctx.patchStats;
    }
}

export { shouldPatchGalaxyNative, patchGalaxyNativeModule };
