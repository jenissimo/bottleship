/** Fragment shaders of D3D9 with more outputs, which count samples for occlusion queries (shared/occlusion-counters.ts). */

/** Bind group of a counting pipeline that holds the weights of the current draw. */
export const COUNTER_WEIGHTS_GROUP = 1;

/** The D3D9 fragment shader `wgsl` with `targets` counter outputs from `location` on. */
export function countingFragment(wgsl: string, location: number, targets = 1): string {
    const entry = /@fragment\s+fn fs_main\((\w+):\s*(\w+)\)\s*->\s*(?:@location\(0\)\s*)?(\w+(?:<[^>]+>)?)\s*\{/;
    const match = entry.exec(wgsl);
    if (!match) throw new Error("Unrecognized D3D9 fragment entry point");
    const [, argument, inputType, outputType] = match;
    let fields: string, assignments: string;
    if (outputType === "vec4<f32>") {
        fields = "@location(0) color: vec4<f32>,";
        assignments = "out.color = value;";
    } else {
        const body = new RegExp("struct " + outputType + "\\s*\\{([^}]+)\\}").exec(wgsl)?.[1];
        if (!body) throw new Error("Missing D3D9 fragment output structure");
        fields = body;
        const names = [...body.matchAll(/(?:@\w+\([^)]*\)\s*)+(\w+)\s*:/g)].map(m => m[1]);
        if (!names.length) throw new Error("Empty D3D9 fragment output structure");
        assignments = names.map(name => `out.${name} = value.${name};`).join("\n");
    }
    const counters = Array.from({ length: targets }, (_, t) => t);
    const original = wgsl.replace(entry, `fn d3d9_query_fragment(${argument}: ${inputType}) -> ${outputType} {`);
    return original + `
@group(${COUNTER_WEIGHTS_GROUP}) @binding(0) var<uniform> d3d9QueryWeights: vec4<f32>;
struct D3D9CountOutput {
${fields}
${counters.map(t => `@location(${location + t}) querySamples${t}: f32,`).join("\n")}
}
@fragment fn fs_main(${argument}: ${inputType}) -> D3D9CountOutput {
let value = d3d9_query_fragment(${argument});
var out: D3D9CountOutput;
${assignments}
${counters.map(t => `out.querySamples${t} = d3d9QueryWeights[${t}];`).join("\n")}
return out;
}`;
}
