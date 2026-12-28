import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { parseDxbcShader } from "../../../../src/worker/backends/d3d1x/dxbc";

// Only retain the shaders the translator tests exercise. The PE images stay in out/.
const upstream = new URL("../../../../vendor/webwindows/crates/d3dgpu-dxbc/tests/fixtures/", import.meta.url);
const shaders = new Map<string, Uint8Array>();
for (const file of [
    "basic.vs.vs_4_0", "basic.ps.ps_4_0", "basic.vs.vs_5_0", "basic.ps.ps_5_0",
    "outputs.vs.vs_5_0", "outputs.ps.ps_5_0", "outputs.ps2.ps_5_0",
    "textures.ps.ps_4_1", "compute.cs.cs_5_0",
]) {
    shaders.set(file, readFileSync(new URL(file + ".dxbc", upstream)));
}

for (const api of ["d3d10", "d3d10_1", "d3d11"]) {
    const image = readFileSync(new URL(`../../../wwt64-fixtures/out/${api}.exe`, import.meta.url));
    for (let p = image.indexOf("DXBC"); p >= 0; p = image.indexOf("DXBC", p + 4)) {
        const { bytes, shader: { stage } } = parseDxbcShader(image.subarray(p));
        assert(stage === "vertex" || stage === "pixel");
        assert(!shaders.has(`${api}.${stage}`), `Duplicate ${stage} shader in ${api}`);
        shaders.set(`${api}.${stage}`, bytes);
    }
    for (const stage of ["vertex", "pixel"]) assert(shaders.has(`${api}.${stage}`), `Missing ${stage} shader in ${api}`);
}

for (const [name, bytes] of shaders) writeFileSync(new URL(name + ".dxbc", import.meta.url), bytes);
