import { expect, test } from "bun:test";
import { RecentModules, withShader, type PipelineRecipe } from "../../src/worker/backends/webgpu/shared/shader-modules";

const shader = (name: string): GPUShaderModule => ({ name }) as unknown as GPUShaderModule;

test("a recipe with a shader is the pipeline it was taken from", () => {
    const recipe: PipelineRecipe = {
        layout: "auto",
        vertex: { entryPoint: "vs_main", buffers: [null] },
        fragment: { entryPoint: "fs_main", targets: [{ format: "rgba8unorm" }] },
        multisample: { count: 4 },
    };
    const module = shader("a");
    const built = withShader(recipe, module);
    expect(built).toEqual({ ...recipe, vertex: { ...recipe.vertex, module }, fragment: { ...recipe.fragment, module } });
    expect("module" in recipe.vertex || "module" in recipe.fragment).toBe(false);
});

test("recent modules are shared, and only the last few are kept", () => {
    const modules = new RecentModules<GPUShaderModule>(3);
    const made: string[] = [];
    const get = (name: string) => modules.get(name, () => { made.push(name); return shader(name); });
    const a = get("a");
    for (const name of ["b", "c", "a", "d"]) get(name);
    expect(get("a")).toBe(a);
    expect(made).toEqual(["a", "b", "c", "d"]);
    expect(modules.size).toBe(3);
    get("b"); // was the one used longest ago
    expect(made).toEqual(["a", "b", "c", "d", "b"]);
    modules.clear();
    expect(modules.size).toBe(0);
    expect(get("a")).not.toBe(a);
});
