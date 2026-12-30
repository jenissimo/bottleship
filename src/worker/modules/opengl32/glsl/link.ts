/** Joins the compiled shaders of a program: varyings, attributes, outputs, uniforms, and the text of both modules. */

import type { ShaderStage, ShaderUnit, Variable } from "./ast";
import { LEGACY_ATTRIBUTE_LOCATIONS } from "./builtins";
import { StageEmitter, textureType } from "./emitter";
import {
    BIND_GROUP_COUNTERS, BIND_GROUP_TEXTURES, BIND_GROUP_UNIFORMS, BINDING_DEFAULT_BLOCK, BINDING_DRIVER, BINDING_FIRST_BLOCK,
    ProgramInterface, STAGE_BIT, type SamplerSlot,
} from "./interface";
import { structLayout, uniformEntries, type UniformEntry } from "./layout";
import { GlslError } from "./preprocessor";
import {
    componentCount, sameType, scalarOf, typeName, vectorType, type GlslType, type SamplerType, type StructType,
} from "./types";

export interface LinkOptions {
    /** `glBindAttribLocation`. */
    readonly attributeLocations?: ReadonlyMap<string, number>;
    /** `glBindFragDataLocation`. */
    readonly outputLocations?: ReadonlyMap<string, number>;
    readonly maxAttributes?: number;
    readonly maxVaryings?: number;
    readonly maxStageTextures?: number;
}

export type ComponentClass = "float" | "int" | "uint";

/** One `@location` of the vertex module. */
export interface VertexInput {
    /** Generic attribute index that feeds it. */
    readonly attribute: number;
    readonly components: number;
    readonly scalar: ComponentClass;
}

export interface ProgramAttribute { readonly name: string; readonly type: GlslType; readonly arraySize: number; readonly location: number }

export interface ProgramSampler {
    readonly name: string;
    readonly type: SamplerType;
    /** Texture slot of every array element, -1 for one the shaders do not read. */
    readonly slots: readonly number[];
}

export interface ProgramBlock {
    readonly name: string;
    readonly binding: number;
    readonly size: number;
    readonly stages: number;
    /** `layout(binding = n)`, else 0. */
    readonly initialBinding: number;
    readonly entries: readonly UniformEntry[];
}

export interface TextureSlot { readonly type: SamplerType; readonly stages: number }

export interface ShaderModuleText {
    readonly text: string;
    /** Constants the module declares: WebGPU refuses a value for any other. */
    readonly overrides: readonly string[];
}

/** Plain data: it can be cached, or sent to another worker. */
export interface LinkedProgram {
    readonly vertex: ShaderModuleText;
    readonly fragment: ShaderModuleText;
    readonly attributes: readonly ProgramAttribute[];
    readonly vertexInputs: readonly VertexInput[];
    readonly uniforms: readonly UniformEntry[];
    readonly initialValues: readonly { readonly name: string; readonly values: readonly number[] }[];
    readonly defaultBlockSize: number;
    readonly driverBlockSize: number;
    readonly blocks: readonly ProgramBlock[];
    readonly samplers: readonly ProgramSampler[];
    readonly textures: readonly TextureSlot[];
    readonly outputs: readonly { readonly name: string; readonly location: number; readonly scalar: ComponentClass }[];
    readonly writesDepth: boolean;
    readonly writesPointSize: boolean;
}

const DRIVER_HEADER_SIZE = 32;

/** A pipeline of a pass with a colour target needs a fragment stage, even for depth and stencil alone. */
const NO_FRAGMENT_SHADER = "@fragment fn fragmentMain() {}";

/** A varying or attribute split into what one location holds. */
interface Leaf { readonly path: string; readonly type: GlslType }

function leaves(type: GlslType, path = ""): Leaf[] {
    if (type.kind === "array") return Array.from({ length: type.length ?? 0 }, (_, i) => leaves(type.element, `${path}[${i}]`)).flat();
    if (type.kind === "matrix") return Array.from({ length: type.cols }, (_, i) => ({ path: `${path}[${i}]`, type: vectorType("float", type.rows) }));
    if (type.kind === "struct") return type.fields.flatMap(field => leaves(field.type, `${path}.m_${field.name}`));
    return [{ path, type }];
}

/** Fragment inputs whose vertex output has another name. */
const VERTEX_COUNTERPARTS: Readonly<Record<string, { readonly front: string; readonly back: string | null }>> = {
    gl_Color: { front: "gl_FrontColor", back: "gl_BackColor" },
    gl_SecondaryColor: { front: "gl_FrontSecondaryColor", back: "gl_BackSecondaryColor" },
};
/** @transient(a constant table, never written) */
const FRAGMENT_SYSTEM_INPUTS = new Set(["gl_FragCoord", "gl_FrontFacing", "gl_PointCoord"]);
/** @transient(a constant table, never written) */
const VERTEX_SYSTEM_INPUTS = new Set(["gl_VertexID", "gl_InstanceID", "gl_InstanceIDARB"]);

interface Varying { readonly location: number; readonly type: string; readonly attribute: string; readonly write: string; readonly read: string }

class Linker {
    private readonly shared = new ProgramInterface();
    private readonly vertex: StageEmitter;
    private readonly fragment: StageEmitter;
    private readonly vertexUnits: readonly ShaderUnit[];
    private readonly fragmentUnits: readonly ShaderUnit[];
    private readonly varyings: Varying[] = [];
    private readonly warnings: string[];

    constructor(units: readonly ShaderUnit[], private readonly options: LinkOptions, warnings: string[]) {
        this.vertexUnits = units.filter(unit => unit.stage === "vertex");
        this.fragmentUnits = units.filter(unit => unit.stage === "fragment");
        if (!this.vertexUnits.length) throw new GlslError(0, "the program has no vertex shader");
        this.vertex = new StageEmitter(this.vertexUnits, "vertex", this.shared);
        this.fragment = new StageEmitter(this.fragmentUnits, "fragment", this.shared);
        this.warnings = warnings;
    }

    link(): LinkedProgram {
        const hasFragment = this.fragmentUnits.length > 0;
        const fragmentMain = hasFragment ? this.fragment.emitMain() : "";
        const fragmentStart = this.fragment.emitInitializers();
        const vertexMain = this.vertex.emitMain();
        const vertexStart = this.vertex.emitInitializers();
        this.linkVaryings();
        const attributes = this.linkAttributes();
        const fragmentEntry = hasFragment ? this.fragmentEntry(fragmentMain, fragmentStart) : { text: NO_FRAGMENT_SHADER, outputs: [] };
        const vertexEntry = this.vertexEntry(vertexMain, vertexStart, attributes);
        this.checkTextures();
        this.reportUnsupported();

        const uniforms = [...this.shared.uniforms.values()].map(({ variable }) => variable);
        const block: StructType = { kind: "struct", name: "BsUniforms", fields: uniforms.map(({ name, type }) => ({ name, type })) };
        const { offsets, size } = structLayout(block);
        const samplers = [...this.shared.samplers.values()];
        return {
            vertex: this.moduleText(this.vertex, "vertex", block, vertexEntry),
            fragment: this.moduleText(this.fragment, "fragment", block, fragmentEntry.text),
            attributes: attributes.map(({ variable, location }) => {
                const { type } = variable;
                return type.kind === "array" ? { name: `${variable.name}[0]`, type: type.element, arraySize: type.length ?? 0, location }
                    : { name: variable.name, type, arraySize: 1, location };
            }),
            vertexInputs: attributes.flatMap(({ location, parts }) => parts.map((part, i): VertexInput => ({
                attribute: location + i, components: componentCount(part.type), scalar: componentClass(part.type),
            }))),
            uniforms: uniforms.flatMap(({ name, type }, i) => uniformEntries(name, type, offsets[i])),
            initialValues: uniforms.flatMap(({ name, init }) => init?.op === "const" ? [{ name, values: init.value }] : []),
            defaultBlockSize: size,
            driverBlockSize: DRIVER_HEADER_SIZE + Math.max(1, samplers.length) * 32,
            blocks: [...this.shared.blocks.values()].map(({ name, type, index, stages, variable }) => ({
                name, binding: BINDING_FIRST_BLOCK + index, size: structLayout(type).size, stages,
                initialBinding: variable.block!.binding ?? 0,
                entries: type.fields.flatMap((field, i) => uniformEntries(
                    variable.block!.instance ? `${variable.block!.name}.${field.name}` : field.name, field.type,
                    structLayout(type).offsets[i], field.rowMajor)),
            })),
            samplers: groupSamplers(samplers),
            textures: samplers.map(({ type, stages }) => ({ type, stages })),
            outputs: fragmentEntry.outputs,
            writesDepth: this.usedBuiltin(this.fragment, "gl_FragDepth") !== null,
            writesPointSize: this.usedBuiltin(this.vertex, "gl_PointSize") !== null,
        };
    }

    private usedBuiltin(emitter: StageEmitter, name: string): string | null {
        for (const [variable, wgsl] of emitter.globals) if (variable.builtin && variable.name === name) return wgsl;
        return null;
    }

    private declared(units: readonly ShaderUnit[], name: string, storage: "in" | "out"): Variable | null {
        for (const unit of units) {
            const found = unit.globals.find(variable => variable.storage === storage && interfaceName(variable) === name) ?? unit.builtins.get(name);
            if (found) return found;
        }
        return null;
    }

    // ---- varyings

    private linkVaryings(): void {
        for (const [input, read] of [...this.fragment.globals]) {
            if (input.storage !== "in" || FRAGMENT_SYSTEM_INPUTS.has(input.name)) continue;
            const counterpart = input.builtin ? VERTEX_COUNTERPARTS[input.name] : undefined;
            const output = this.declared(this.vertexUnits, counterpart?.front ?? interfaceName(input), "out");
            if (!output) {
                this.warnings.push(`warning: the vertex shader does not write "${input.name}"`);
                continue;
            }
            if (!input.builtin && !sameType(input.type, output.type)) {
                throw new GlslError(0, `"${input.name}" is ${typeName(output.type)} in the vertex shader and ${typeName(input.type)} in the fragment shader`);
            }
            const back = counterpart?.back ? this.usedBuiltin(this.vertex, counterpart.back) : null;
            const front = this.vertex.global(output);
            const written = new Set(leaves(output.type).map(leaf => leaf.path));
            for (const { path, type } of leaves(input.type)) {
                if (!written.has(path)) continue;
                const attribute = interpolation(input, output, type);
                const wgsl = this.fragment.types.value(type);
                const add = (source: string, target: (value: string) => string): string => {
                    const location = this.varyings.length;
                    const name = `bsIn.l${location}`;
                    this.varyings.push({
                        location, type: wgsl, attribute, write: `bsOut.l${location} = ${source};`, read: target(name),
                    });
                    return name;
                };
                // The compatibility profile clamps vertex colours before they are interpolated.
                const color = (name: string): string => counterpart ? `clamp(${name}, vec4f(0.0f), vec4f(1.0f))` : `${name}${path}`;
                const frontName = add(color(front), value => `${read}${path} = ${value};`);
                if (!back) continue;
                const twoSided = this.fragment.override("bsTwoSided", "override bsTwoSided: bool = false;");
                add(color(back), value => `${read} = select(${frontName}, ${value}, ${twoSided} && !bsIn.front);`);
            }
        }
        const limit = this.options.maxVaryings ?? 16;
        if (this.varyings.length > limit) throw new GlslError(0, `the program needs ${this.varyings.length} varyings, the limit is ${limit}`);
    }

    // ---- attributes

    private linkAttributes(): { variable: Variable; wgsl: string; location: number; parts: Leaf[] }[] {
        const used = [...this.vertex.globals].filter(([variable]) => variable.storage === "in" && !VERTEX_SYSTEM_INPUTS.has(variable.name))
            .map(([variable, wgsl]) => ({ variable, wgsl, parts: leaves(variable.type), location: this.fixedLocation(variable) }));
        const limit = this.options.maxAttributes ?? 16;
        const occupied = new Set<number>();
        for (const { location, parts } of used) if (location >= 0) parts.forEach((_, i) => occupied.add(location + i));
        for (const entry of used) {
            if (entry.location >= 0) continue;
            let at = 0;
            while (entry.parts.some((_, i) => occupied.has(at + i))) at++;
            entry.location = at;
            entry.parts.forEach((_, i) => occupied.add(at + i));
        }
        const beyond = used.find(({ location, parts }) => location + parts.length > limit);
        if (beyond) throw new GlslError(0, `attribute "${beyond.variable.name}" does not fit into ${limit} attributes`);
        return used.sort((a, b) => a.location - b.location);
    }

    private fixedLocation({ name, location, builtin }: Variable): number {
        return location ?? (builtin ? LEGACY_ATTRIBUTE_LOCATIONS[name] : this.options.attributeLocations?.get(name)) ?? -1;
    }

    // ---- entry points

    private vertexEntry(main: string, start: string[], attributes: ReturnType<Linker["linkAttributes"]>): string {
        const inputs: string[] = [];
        const body: string[] = [];
        for (const { wgsl, parts } of attributes) for (const { path, type } of parts) {
            const at = inputs.length;
            const spelled = this.vertex.types.value(type);
            // vertexModuleText fills the marks in once the format of the array is known.
            inputs.push(`@location(${at}) a${at}: ${mark(at, "type", spelled)}`);
            body.push(`${wgsl}${path} = ${mark(at, "open", "")}bsIn.a${at}${mark(at, "close", "")};`);
        }
        for (const [variable, wgsl] of this.vertex.globals) {
            if (variable.storage !== "in" || !VERTEX_SYSTEM_INPUTS.has(variable.name)) continue;
            const [builtin, name] = variable.name === "gl_VertexID" ? ["vertex_index", "vertex"] : ["instance_index", "instance"];
            if (!inputs.some(input => input.includes(builtin))) inputs.push(`@builtin(${builtin}) ${name}: u32`);
            body.push(`${wgsl} = i32(bsIn.${name});`);
        }
        const position = this.usedBuiltin(this.vertex, "gl_Position");
        const flip = this.vertex.yFlip();
        const depth = this.vertex.override("bsZSign", "override bsZSign: f32 = 1.0f;");
        const outputs = this.varyings.map(({ location, type, attribute }) => `@location(${location}) ${attribute}l${location}: ${type}`);
        return [
            ...(inputs.length ? [`struct BsVertexIn { ${inputs.join(", ")} }`] : []),
            `struct BsVertexOut { ${["@invariant @builtin(position) position: vec4f", ...outputs].join(", ")} }`,
            `@vertex fn vertexMain(${inputs.length ? "bsIn: BsVertexIn" : ""}) -> BsVertexOut {`,
            ...indent([...body, ...start.map(line => line.trim()), `${main}();`, "var bsOut: BsVertexOut;"]),
            ...(position ? indent([
                `let p = ${position};`,
                // Clip space is -w to w deep in GL and 0 to w in WebGPU.
                `bsOut.position = vec4f(p.x, p.y * ${flip}, (p.z * ${depth} + p.w) * 0.5f, p.w);`,
            ]) : []),
            ...indent(this.varyings.map(({ write }) => write)),
            "    return bsOut;",
            "}",
        ].join("\n");
    }

    private fragmentEntry(main: string, start: string[]): { text: string; outputs: LinkedProgram["outputs"] } {
        const { fragment } = this;
        const body = this.varyings.map(({ read }) => read);
        const inputs = [
            "@builtin(position) position: vec4f", "@builtin(front_facing) front: bool",
            ...this.varyings.map(({ location, type, attribute }) => `@location(${location}) ${attribute}l${location}: ${type}`),
        ];
        const coordinate = this.usedBuiltin(fragment, "gl_FragCoord");
        if (coordinate) {
            fragment.usesDriver = true;
            body.push(`${coordinate} = vec4f(bsIn.position.xy * bsD.frag.xy + bsD.frag.zw, bsIn.position.zw);`);
            if (this.fragmentUnits.some(unit => unit.originUpperLeft)) body.push(`${coordinate}.y = bsD.misc.y - ${coordinate}.y;`);
            if (this.fragmentUnits.some(unit => unit.pixelCenterInteger)) {
                body.push(`${coordinate}.x -= 0.5f;`, `${coordinate}.y -= 0.5f;`);
            }
        }
        const facing = this.usedBuiltin(fragment, "gl_FrontFacing");
        if (facing) body.push(`${facing} = bsIn.front;`);
        const point = this.usedBuiltin(fragment, "gl_PointCoord");
        if (point) body.push(`${point} = vec2f(0.5f);`);

        const colors = this.linkOutputs();
        const depth = this.usedBuiltin(fragment, "gl_FragDepth");
        // A target without an output of its own cannot be bound, so location 0 always exists.
        const members = colors.length ? colors.map(({ location, scalar }) => `@location(${location}) c${location}: ${VEC4_OF[scalar]}`) : ["@location(0) c0: vec4f"];
        if (depth) members.push("@builtin(frag_depth) depth: f32");
        const end = colors.map(({ location, value }) => `bsOut.c${location} = ${value};`);
        if (depth) end.push(`bsOut.depth = ${depth};`);
        if (colors.some(({ location, scalar }) => location === 0 && scalar === "float")) {
            fragment.usesDriver = true;
            const func = fragment.override("bsAlphaFunc", "override bsAlphaFunc: u32 = 7u;");
            end.push(`if (${func} != 7u && !${fragment.helpers.compare()}(bsOut.c0.a, bsD.misc.x, ${func})) { discard; }`);
        }
        return {
            outputs: colors.map(({ name, location, scalar }) => ({ name, location, scalar })),
            text: [
                `struct BsFragmentIn { ${inputs.join(", ")} }`,
                `struct BsFragmentOut { ${members.join(", ")} }`,
                "@fragment fn fragmentMain(bsIn: BsFragmentIn) -> BsFragmentOut {",
                ...indent([...body, ...start.map(line => line.trim()), `${main}();`, "var bsOut: BsFragmentOut;", ...end, "return bsOut;"]),
                "}",
            ].join("\n"),
        };
    }

    private linkOutputs(): { name: string; location: number; scalar: ComponentClass; value: string }[] {
        const outputs: { name: string; location: number; scalar: ComponentClass; value: string }[] = [];
        const add = (name: string, first: number, type: GlslType, wgsl: string): void => {
            leaves(type).forEach((leaf, i) => outputs.push({
                name: type.kind === "array" ? `${name}[${i}]` : name, location: first + i, scalar: componentClass(leaf.type),
                value: widen(`${wgsl}${leaf.path}`, leaf.type),
            }));
        };
        const users: { variable: Variable; wgsl: string; location: number }[] = [];
        for (const [variable, wgsl] of this.fragment.globals) {
            if (variable.storage !== "out" || variable.name === "gl_FragDepth") continue;
            if (variable.builtin) {
                const { type } = variable;
                add(variable.name, 0, type.kind === "array" ? { ...type, length: variable.maxIndex + 1 || type.length } : type, wgsl);
            } else users.push({ variable, wgsl, location: variable.location ?? this.options.outputLocations?.get(variable.name) ?? -1 });
        }
        if (users.length && outputs.length) throw new GlslError(0, "gl_FragColor or gl_FragData is written next to other outputs");
        const occupied = new Set(users.flatMap(({ location, variable }) => location < 0 ? [] : leaves(variable.type).map((_, i) => location + i)));
        for (const user of users) {
            if (user.location < 0) {
                user.location = 0;
                while (occupied.has(user.location)) user.location++;
                leaves(user.variable.type).forEach((_, i) => occupied.add(user.location + i));
            }
            add(user.variable.name, user.location, user.variable.type, user.wgsl);
        }
        const doubled = outputs.find((output, i) => outputs.findIndex(other => other.location === output.location) !== i);
        if (doubled) throw new GlslError(0, `two outputs share location ${doubled.location}`);
        return outputs.sort((a, b) => a.location - b.location);
    }

    /** Translated, but without the effect the name promises. */
    private reportUnsupported(): void {
        for (const [emitter, name] of [
            [this.vertex, "gl_ClipVertex"], [this.vertex, "gl_ClipDistance"], [this.fragment, "gl_PointCoord"],
        ] as const) {
            if (this.usedBuiltin(emitter, name)) this.warnings.push(`warning: ${name} has no effect`);
        }
    }

    // ---- modules

    private checkTextures(): void {
        const limit = this.options.maxStageTextures ?? 16;
        for (const stage of ["vertex", "fragment"] as const) {
            const count = [...this.shared.samplers.values()].filter(({ stages }) => stages & STAGE_BIT[stage]).length;
            if (count > limit) throw new GlslError(0, `the ${stage} shader reads ${count} textures, the limit is ${limit}`);
        }
    }

    private moduleText(emitter: StageEmitter, stage: ShaderStage, block: StructType, entry: string): ShaderModuleText {
        const bit = STAGE_BIT[stage];
        const bindings: string[] = [];
        const uniform = (binding: number, name: string, type: string): void => {
            bindings.push(`@group(${BIND_GROUP_UNIFORMS}) @binding(${binding}) var<uniform> ${name}: ${type};`);
        };
        const samplers = [...this.shared.samplers.values()];
        if (emitter.usesDriver) {
            emitter.types.declarations.push(`struct BsDriver { frag: vec4f, misc: vec4f, tex: array<vec4f, ${Math.max(1, samplers.length) * 2}> }`);
            uniform(BINDING_DRIVER, "bsD", "BsDriver");
        }
        if ([...this.shared.uniforms.values()].some(({ stages }) => stages & bit)) {
            emitter.types.block("BsUniforms", block);
            uniform(BINDING_DEFAULT_BLOCK, "bsU", "BsUniforms");
        }
        for (const { type, index, wgsl, stages } of this.shared.blocks.values()) {
            if (!(stages & bit)) continue;
            emitter.types.block(`BsBlock${index}`, type);
            uniform(BINDING_FIRST_BLOCK + index, wgsl, `BsBlock${index}`);
        }
        for (const { slot, type, stages } of samplers) {
            if (!(stages & bit)) continue;
            bindings.push(`@group(${BIND_GROUP_TEXTURES}) @binding(${slot * 2}) var bsT${slot}: ${textureType(type)};`);
            bindings.push(`@group(${BIND_GROUP_TEXTURES}) @binding(${slot * 2 + 1}) var bsS${slot}: ${type.shadow ? "sampler_comparison" : "sampler"};`);
        }
        const variables = [...emitter.globals].map(([variable, name]) => `var<private> ${name}: ${emitter.types.value(variable.type)};`);
        const text = [
            // GLSL allows a derivative in divergent control flow and leaves its value open.
            ...(stage === "fragment" ? ["diagnostic(off, derivative_uniformity);"] : []),
            ...emitter.overrides.values(), ...emitter.types.declarations, ...bindings, ...variables, ...emitter.constants,
            emitter.helpers.text, ...emitter.functions, entry,
        ].filter(Boolean).join("\n");
        return { text: `${text}\n`, overrides: [...emitter.overrides.keys()] };
    }
}

/** The text of a fragment module whose gl_FragColor goes to the first `count` outputs. */
export function broadcastText({ text }: ShaderModuleText, count: number): string {
    const others = Array.from({ length: count - 1 }, (_, i) => i + 1);
    return text.replace("struct BsFragmentOut { @location(0) c0: vec4f", start => start + others.map(output => `, @location(${output}) c${output}: vec4f`).join(""))
        .replace("return bsOut;", end => others.map(output => `bsOut.c${output} = bsOut.c0; `).join("") + end);
}

/** The text of a fragment module that also counts samples: the outputs from `location` on, which belong to nobody else, get what the draw adds to `targets` counters. */
export function countingText(text: string, location: number, targets: number): string {
    const counters = Array.from({ length: targets }, (_, t) => t);
    const added = counters.map(t => `@location(${location + t}) samples${t}: f32`), values = counters.map(t => `bsOut.samples${t} = bsWeights[${t}]; `).join("");
    const isKept = (output: string | undefined): boolean => output === undefined || Number(output) < location;
    const counting = text === NO_FRAGMENT_SHADER
        ? `struct BsFragmentOut { ${added.join(", ")} }\n@fragment fn fragmentMain() -> BsFragmentOut { var bsOut: BsFragmentOut; ${values}return bsOut; }`
        : text.replace(/struct BsFragmentOut \{ (.*) \}/, (_, members: string) =>
            `struct BsFragmentOut { ${[...members.split(", ").filter(member => isKept(/^@location\((\d+)\)/.exec(member)?.[1])), ...added].join(", ")} }`)
            .replace(/^ *bsOut\.c(\d+) = .*\n/gm, (line, output: string) => isKept(output) ? line : "")
            .replace("return bsOut;", end => values + end);
    return `${counting}\n@group(${BIND_GROUP_COUNTERS}) @binding(0) var<uniform> bsWeights: vec4f;\n`;
}

const VEC4_OF: Readonly<Record<ComponentClass, string>> = { float: "vec4f", int: "vec4i", uint: "vec4u" };
const componentClass = (type: GlslType): ComponentClass => scalarOf(type) as ComponentClass;
const indent = (lines: readonly string[]): string[] => lines.map(line => `    ${line}`);

/** The name an input and an output meet by. */
const interfaceName = (variable: Variable): string => variable.block?.name ?? variable.name;

function interpolation(input: Variable, output: Variable, type: GlslType): string {
    if (input.interpolation === "flat" || output.interpolation === "flat" || scalarOf(type) !== "float") return "@interpolate(flat) ";
    const kind = input.interpolation === "noperspective" ? "linear" : "perspective";
    const centroid = input.centroid || output.centroid;
    return kind === "perspective" && !centroid ? "" : `@interpolate(${kind}${centroid ? ", centroid" : ""}) `;
}

function widen(value: string, type: GlslType): string {
    const scalar = componentClass(type);
    const missing = 4 - componentCount(type);
    if (!missing) return value;
    const [zero, one] = scalar === "float" ? ["0.0f", "1.0f"] : scalar === "int" ? ["0i", "1i"] : ["0u", "1u"];
    return `${VEC4_OF[scalar]}(${[value, ...Array<string>(missing - 1).fill(zero), one].join(", ")})`;
}

function groupSamplers(slots: readonly SamplerSlot[]): ProgramSampler[] {
    const groups = new Map<string, { name: string; type: SamplerType; slots: number[] }>();
    for (const { name, type, slot } of slots) {
        const [, base, element] = /^(.*?)(?:\[(\d+)\])?$/.exec(name)!;
        const index = element === undefined ? 0 : Number(element);
        let group = groups.get(base);
        if (!group) groups.set(base, group = { name: element === undefined ? base : `${base}[0]`, type, slots: [] });
        while (group.slots.length <= index) group.slots.push(-1);
        group.slots[index] = slot;
    }
    return [...groups.values()];
}

const mark = (input: number, part: "type" | "open" | "close", standard: string): string => `/*${part}${input}*/${standard}/*end*/`;

/**
 * The vertex module for the arrays that feed it. WebGPU converts normalized integers only, so an
 * attribute of plain integers read as float arrives as integers and is converted in the shader.
 */
export function vertexModuleText(program: Pick<LinkedProgram, "vertex" | "vertexInputs">, classes: readonly ComponentClass[]): string {
    return program.vertex.text.replace(/\/\*(type|open|close)(\d+)\*\/(.*?)\/\*end\*\//g, (_, part: string, at: string, standard: string) => {
        const { scalar, components } = program.vertexInputs[Number(at)];
        const given = classes[Number(at)] ?? scalar;
        if (given === scalar) return standard;
        const spell = (kind: ComponentClass): string => components === 1 ? { float: "f32", int: "i32", uint: "u32" }[kind]
            : `vec${components}${kind[0]}`;
        return part === "type" ? spell(given) : part === "open" ? `${spell(scalar)}(` : ")";
    });
}

export function linkUnits(units: readonly ShaderUnit[], options: LinkOptions, warnings: string[]): LinkedProgram {
    return new Linker(units, options, warnings).link();
}
