import type { D3D1xDeviceSource, D3D1xSink } from "../../backends/d3d1x/commands";
import { createD3D1x } from "../../winapi/d3d1x/d3d";
import type { Screen } from "../../winapi/d3d1x/screen";
import type { Win64Imports } from "./abi";
import { Win64ComGuest } from "./com";
import type { Win64Memory } from "./memory";
import { defineShared } from "./shared";

/** `suspend` lets the calling thread wait for the end of a call. */
export function installD3D1x(imports: Win64Imports, memory: Win64Memory, source: D3D1xSink | D3D1xDeviceSource, screen: Screen,
    suspend: (work: Promise<number>) => void = () => { throw new Error("No thread can wait here"); }) {
    const guest = new Win64ComGuest(imports, memory, suspend), { stats, exports } = createD3D1x(guest, source, screen);
    for (const [dll, table] of Object.entries(exports)) defineShared(imports, dll, guest, table);
    return stats;
}
