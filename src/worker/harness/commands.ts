/**
 * Command registration wiring. Imports the HarnessService singleton and every
 * cmds/* registrar and installs them. Importing THIS module (for its side effect)
 * is all the worker needs to make the harness live.
 *
 * Kept separate from service.ts to avoid import cycles: cmd modules depend only
 * on the HarnessService *type*; the singleton + concrete registration meet here.
 * New command domains (input, time, breakpoints, capture, textures, fs, reg) add
 * one import + one call below as their stages land.
 */

import { harnessService } from "./service";
import { registerStateCommands } from "./cmds/state";
import { registerNetworkCommands } from "./cmds/network";
import { registerDInputCommands } from "./cmds/dinput";
import { registerInputCommands } from "./cmds/input";
import { registerTimeCommands } from "./cmds/time";
import {
    registerAbiAuditCommand,
    registerImportCommands,
    registerStubCleanupAuditCommand,
    registerTrapImportCommand,
} from "./cmds/imports";
import { registerLogCommands } from "./cmds/logs";
import { registerScreenCommands } from "./cmds/screen";
import { registerSceneCommands } from "./cmds/scene";
import { registerCodeSceneCommands } from "./cmds/code-scene";
import { registerBreakpointCommands } from "./cmds/breakpoints";
import { registerTextureCommands } from "./cmds/textures";
import { registerGdiCommands } from "./cmds/gdi";
import { registerGlCommands } from "./cmds/gl";
import { registerGlideCommands } from "./cmds/glide";
import { registerFsCommands } from "./cmds/fs";
import { registerIoCommands } from "./cmds/io";
import { registerIdleCommands } from "./cmds/idle";
import { registerSavestateCommands } from "./cmds/savestate";
import { registerDispatchCommands } from "./cmds/dispatch";
import { registerCensusCommands } from "./cmds/census";
import { registerFnCensusCommands } from "./cmds/fn-census";
import { registerFnUnitCommands } from "./cmds/fn-unit";
import { registerCrossingCommands } from "./cmds/crossings";
import { registerHleCommands } from "./cmds/hle";
import { registerPacingCommands } from "./cmds/pacing";
import { registerFixtureCommands } from "./cmds/fixture";
import { registerRegistryCommands } from "./cmds/reg";
import { registerWmTraceCommands } from "./cmds/wm-trace";
import { registerPaintTraceCommands } from "./cmds/paint-trace";
import { registerAssertCommands } from "./cmds/assert";
import { registerRecordCommands } from "./cmds/record";
import { registerMemTrapCommands } from "./cmds/memtrap";
import { registerMemoryCommands } from "./cmds/memory";
import { registerPerfCommands } from "./cmds/perf";
import { registerLfbUnpackCommands } from "./cmds/lfb-unpack";
import { registerFadeProbeCommands } from "./cmds/fadeprobe";
import { registerReadbackDiffCommands } from "./cmds/readback-diff";
import { registerAudioCommands } from "./cmds/audio";
import { registerOpenAlCommands } from "./cmds/openal";
import { registerDbgCommands } from "./cmds/dbg";
import { registerFpuCommands } from "./cmds/fpu";
import { registerApiTranscriptCommands } from "./cmds/api-transcript";
import { registerCodegenCommands } from "./cmds/codegen";
import { registerResourceCommands } from "./cmds/resources";
import { registerHeapCommands } from "./cmds/heap";
import { registerGpuCommands } from "./cmds/gpu";
import { registerReferenceCommands } from "./cmds/reference";
import { registerDDrawConformanceCommands } from "./cmds/ddraw-conformance";
import { registerD3D9ConformanceCommands } from "./cmds/d3d9-conformance";
import { registerShaderCommands } from "./cmds/shader";
import { registerEffectCommands, registerD3dxTextureCommands } from "./cmds/effects";
import { registerRenderBoundaryCommands } from "./cmds/render-boundary";
import { registerFootprintCommands } from "./cmds/footprint";

let installed = false;

/** Idempotent: wire all harness commands onto the singleton. */
export function installHarnessCommands(): void {
    if (installed) return;
    installed = true;
    registerStateCommands(harnessService);
    registerNetworkCommands(harnessService);
    registerDInputCommands(harnessService);
    registerInputCommands(harnessService);
    registerTimeCommands(harnessService);
    registerImportCommands(harnessService);
    registerAbiAuditCommand(harnessService);
    registerTrapImportCommand(harnessService);
    registerStubCleanupAuditCommand(harnessService);
    registerLogCommands(harnessService);
    registerScreenCommands(harnessService);
    registerSceneCommands(harnessService);
    registerCodeSceneCommands(harnessService);
    registerBreakpointCommands(harnessService);
    registerTextureCommands(harnessService);
    registerGdiCommands(harnessService);
    registerGlCommands(harnessService);
    registerGlideCommands(harnessService);
    registerGpuCommands(harnessService);
    registerFsCommands(harnessService);
    registerIoCommands(harnessService);
    registerIdleCommands(harnessService);
    registerSavestateCommands(harnessService);
    registerDispatchCommands(harnessService);
    registerCensusCommands(harnessService);
    registerFnCensusCommands(harnessService);
    registerFnUnitCommands(harnessService);
    registerCrossingCommands(harnessService);
    registerHleCommands(harnessService);
    registerPacingCommands(harnessService);
    registerFixtureCommands(harnessService);
    registerRegistryCommands(harnessService);
    registerWmTraceCommands(harnessService);
    registerPaintTraceCommands(harnessService);
    registerAssertCommands(harnessService);
    registerRecordCommands(harnessService);
    registerMemTrapCommands(harnessService);
    registerMemoryCommands(harnessService);
    registerPerfCommands(harnessService);
    registerLfbUnpackCommands(harnessService);
    registerFadeProbeCommands(harnessService);
    registerReadbackDiffCommands(harnessService);
    registerAudioCommands(harnessService);
    registerOpenAlCommands(harnessService);
    registerDbgCommands(harnessService);
    registerFpuCommands(harnessService);
    registerApiTranscriptCommands(harnessService);
    registerCodegenCommands(harnessService);
    registerResourceCommands(harnessService);
    registerHeapCommands(harnessService);
    registerReferenceCommands(harnessService);
    registerDDrawConformanceCommands(harnessService);
    registerD3D9ConformanceCommands(harnessService);
    registerShaderCommands(harnessService);
    registerEffectCommands(harnessService);
    registerD3dxTextureCommands(harnessService);
    registerRenderBoundaryCommands(harnessService);
    registerFootprintCommands(harnessService);
}

// Install on import so a bare `import './harness/commands'` is sufficient.
installHarnessCommands();
