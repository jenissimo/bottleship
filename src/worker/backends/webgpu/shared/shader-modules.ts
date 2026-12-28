/**
 * Chrome books a living GPUShaderModule as memory of 100 times the length of its WGSL. A few hundred
 * large ones pass the limit V8 has for a heap, and from then on it collects the whole heap several
 * times a frame. So nothing may keep a module once its pipeline is built: not the state a variant is
 * built from later, not a closure, and not a cache without a bound.
 */

/** What a later variant of a render pipeline needs of it: everything but the shader. */
export interface PipelineRecipe extends Omit<GPURenderPipelineDescriptor, "vertex" | "fragment"> {
    vertex: Omit<GPUVertexState, "module">;
    fragment: Omit<GPUFragmentState, "module">;
}

/** The pipeline whose two stages are in `module`. */
export function withShader(recipe: PipelineRecipe, module: GPUShaderModule): GPURenderPipelineDescriptor {
    return { ...recipe, vertex: { ...recipe.vertex, module }, fragment: { ...recipe.fragment, module } };
}

/** The last few modules, or what holds one each, for pipelines in a row that share one. */
export class RecentModules<T extends GPUShaderModule | Promise<GPUShaderModule> | { readonly module: GPUShaderModule }> {
    private readonly modules = new Map<string, T>();

    constructor(private readonly limit = 16) {}

    get size(): number { return this.modules.size; }

    get(key: string, create: () => T): T {
        const known = this.modules.get(key);
        if (known) this.modules.delete(key);
        const module = known ?? create();
        this.modules.set(key, module);
        if (this.modules.size > this.limit) this.modules.delete(this.modules.keys().next().value!);
        return module;
    }

    clear(): void { this.modules.clear(); }
}