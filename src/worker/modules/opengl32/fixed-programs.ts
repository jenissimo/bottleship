/** The stages of a draw that the fixed functions run, as assembled programs: finds the switches that are set and the text for them. */

import { Logger, LogCategory } from "../../core/logger";
import { assembleProgram, type AssembledProgram } from "./arb";
import { capabilitiesOf } from "./capabilities";
import {
    GL_ADD, GL_ADD_SIGNED, GL_AMBIENT, GL_AMBIENT_AND_DIFFUSE, GL_BACK, GL_BLEND, GL_COLOR_MATERIAL, GL_COLOR_SUM, GL_COMBINE, GL_CONSTANT, GL_DECAL,
    GL_DIFFUSE, GL_DOT3_RGB, GL_DOT3_RGB_EXT, GL_DOT3_RGBA, GL_DOT3_RGBA_EXT, GL_EMISSION, GL_EXP, GL_EXP2, GL_EYE_LINEAR, GL_FOG, GL_FOG_COORD, GL_FRONT,
    GL_INTERPOLATE, GL_LIGHT0, GL_LIGHT_MODEL_COLOR_CONTROL, GL_LIGHT_MODEL_LOCAL_VIEWER, GL_LIGHT_MODEL_TWO_SIDE, GL_LIGHTING, GL_MAX_TEXTURE_UNITS,
    GL_NONE, GL_NORMALIZE, GL_NORMAL_MAP, GL_OBJECT_LINEAR, GL_ONE_MINUS_SRC_ALPHA, GL_ONE_MINUS_SRC_COLOR, GL_PREVIOUS, GL_PRIMARY_COLOR, GL_REFLECTION_MAP,
    GL_REPLACE, GL_RESCALE_NORMAL, GL_SEPARATE_SPECULAR_COLOR, GL_SPECULAR, GL_SPHERE_MAP, GL_SRC_ALPHA, GL_SUBTRACT, GL_TEXTURE0,
    MAX_TEXTURE_COORDS,
} from "./constants";
import { boundTextureStorageId, type GLTexGenState, type GLTextureUnit, type OpenGLContext } from "./context";
import {
    BACK_TRACKING_SHIFT, COLOR_SUM, SHADOW_TARGET, Combine, COMBINE_ARGUMENT_BITS, COMBINE_ARGUMENTS_SHIFT, COMBINE_SCALE_SHIFT, CombineOperand, CombineSource, Environment,
    ENVIRONMENT_SHIFT, fixedFragmentText, fixedVertexText, FogMode, FragmentWord, FRONT_TRACKING_SHIFT, Generation, POSITIONAL_SHIFT, SPOT_SHIFT, Texel, Tracking,
    UNIT_WORDS, UnitWord, VertexFlag, VertexWord,
} from "./fixed-program-text";
import { DEPTH_LAYOUT } from "./texel-layout";
import { BaseFormat, sampledFormat } from "./texture";
import { levelsInUse, mipChainOf, TextureTarget, type GLTextureObject } from "./texture-object";
import { WordMap } from "./word-map";

function assemble(stage: "vertex" | "fragment", text: string): AssembledProgram {
    const { program, log } = assembleProgram(stage, text);
    if (!program) throw new Error(`opengl32: the ${stage} stage of the fixed functions does not load: ${log}\n${text}`);
    Logger.info(LogCategory.SYSTEM, `opengl32: a ${stage} stage of the fixed functions, ${text.split("\n").length} lines`);
    return program;
}

const assembleVertex = (key: Int32Array): AssembledProgram => assemble("vertex", fixedVertexText(key));
const assembleFragment = (key: Int32Array): AssembledProgram => assemble("fragment", fixedFragmentText(key));

/** @transient(the program of a key is always the same) */
const vertexPrograms = new WordMap<AssembledProgram>();
/** @transient(the program of a key is always the same) */
const fragmentPrograms = new WordMap<AssembledProgram>();
/** @transient(filled and read inside one draw) */
const vertexKey = new Int32Array(VertexWord.GENERATION + MAX_TEXTURE_COORDS);
/** @transient(filled and read inside one draw) */
const fragmentKey = new Int32Array(FragmentWord.UNITS + MAX_TEXTURE_COORDS * UNIT_WORDS);

// ---- Vertices

function generationOf({ mode }: GLTexGenState): Generation {
    switch (mode) {
        case GL_OBJECT_LINEAR: return Generation.OBJECT;
        case GL_SPHERE_MAP: return Generation.SPHERE;
        case GL_REFLECTION_MAP: return Generation.REFLECTION;
        case GL_NORMAL_MAP: return Generation.NORMAL;
        case GL_EYE_LINEAR: default: return Generation.EYE;
    }
}

function trackingOf(parameter: number): Tracking {
    switch (parameter) {
        case GL_AMBIENT: return Tracking.AMBIENT;
        case GL_DIFFUSE: return Tracking.DIFFUSE;
        case GL_SPECULAR: return Tracking.SPECULAR;
        case GL_EMISSION: return Tracking.EMISSION;
        case GL_AMBIENT_AND_DIFFUSE: default: return Tracking.AMBIENT_AND_DIFFUSE;
    }
}

function describeLighting({ enableFlags, hints, lights, colorMaterialFace, colorMaterialParam }: OpenGLContext): number {
    let flags: number = VertexFlag.LIGHTING;
    if (hints.get(GL_LIGHT_MODEL_TWO_SIDE)) flags |= VertexFlag.TWO_SIDED;
    if (hints.get(GL_LIGHT_MODEL_LOCAL_VIEWER)) flags |= VertexFlag.LOCAL_VIEWER;
    if (hints.get(GL_LIGHT_MODEL_COLOR_CONTROL) === GL_SEPARATE_SPECULAR_COLOR) flags |= VertexFlag.SEPARATE_SPECULAR;
    if (enableFlags.has(GL_COLOR_MATERIAL)) {
        const tracking = trackingOf(colorMaterialParam);
        if (colorMaterialFace !== GL_BACK) flags |= tracking << FRONT_TRACKING_SHIFT;
        if (colorMaterialFace !== GL_FRONT && flags & VertexFlag.TWO_SIDED) flags |= tracking << BACK_TRACKING_SHIFT;
    }
    let on = 0;
    for (let i = 0; i < lights.length; i++) {
        if (!enableFlags.has(GL_LIGHT0 + i)) continue;
        on |= 1 << i | +(lights[i].position[3] !== 0) << POSITIONAL_SHIFT + i | +(lights[i].spotCutoff !== 180) << SPOT_SHIFT + i;
    }
    vertexKey[VertexWord.LIGHTS] = on;
    return flags;
}

/** The vertex stage in front of these fragments; null stands for fragments that read nothing. */
export function fixedVertexProgram(ctx: OpenGLContext, fragment: AssembledProgram | null): AssembledProgram {
    const { enableFlags } = ctx, reads = fragment?.unit.builtins;
    vertexKey.fill(0);
    let flags = fragment?.coordinates ?? 0, usesNormals = false;
    if (reads?.has("gl_Color")) flags |= VertexFlag.COLOR;
    if (reads?.has("gl_SecondaryColor")) flags |= VertexFlag.SECONDARY_COLOR;
    if (reads?.has("gl_FogFragCoord")) flags |= ctx.fogCoordSource === GL_FOG_COORD ? VertexFlag.FOG | VertexFlag.FOG_COORDINATE : VertexFlag.FOG;
    if (flags & (VertexFlag.COLOR | VertexFlag.SECONDARY_COLOR) && enableFlags.has(GL_LIGHTING)) {
        flags |= describeLighting(ctx);
        usesNormals = vertexKey[VertexWord.LIGHTS] !== 0;
    }
    for (let set = 0; set < MAX_TEXTURE_COORDS; set++) {
        const { enabled, coordinates } = ctx.textureGeneration[set];
        if (!enabled || !(flags >> set & 1)) continue;
        let word = 0;
        for (let i = 0; i < 4; i++) {
            if (!(enabled >> i & 1)) continue;
            const generation = generationOf(coordinates[i]);
            usesNormals ||= generation >= Generation.SPHERE;
            word |= generation << i * 3;
        }
        vertexKey[VertexWord.GENERATION + set] = word;
    }
    // GL lets GL_RESCALE_NORMAL normalize as well.
    if (usesNormals && (enableFlags.has(GL_NORMALIZE) || enableFlags.has(GL_RESCALE_NORMAL))) flags |= VertexFlag.UNIT_NORMALS;
    vertexKey[VertexWord.FLAGS] = flags;
    return vertexPrograms.get(vertexKey, vertexKey.length, assembleVertex);
}

// ---- Fragments

interface Sampled { version: number; /** Target and Texel bits of the word TEXTURE, 0 for a texture that switches its unit off. */ word: number }
/** @transient(follows the versions of the textures) */
const sampled = new WeakMap<GLTextureObject, Sampled>();

/** The components of a base format that a texture function has values for. */
function componentsOf(format: BaseFormat): number {
    switch (format) {
        case BaseFormat.ALPHA: return Texel.HAS_ALPHA;
        case BaseFormat.LUMINANCE: case BaseFormat.RED: case BaseFormat.RG: case BaseFormat.RGB: return Texel.HAS_RGB;
        case BaseFormat.INTENSITY: return Texel.HAS_RGB | Texel.HAS_ALPHA | Texel.IS_INTENSITY;
        default: return Texel.HAS_RGB | Texel.HAS_ALPHA;
    }
}

function textureWord(texture: GLTextureObject | undefined, target: TextureTarget): number {
    if (!texture) return 0;
    let known = sampled.get(texture);
    if (known?.version !== texture.version) {
        const chain = mipChainOf(texture, true), compares = target === TextureTarget.D2 && chain?.layout === DEPTH_LAYOUT && texture.compareMode !== GL_NONE;
        const word = chain && levelsInUse(texture, chain) ? (compares ? SHADOW_TARGET : target + 1) | componentsOf(sampledFormat(texture)) : 0;
        sampled.set(texture, known = { version: texture.version, word });
    }
    return known.word;
}

/** Of the targets that are on, the one that a unit reads. */
const targetOf = (enabled: number): TextureTarget => enabled >> TextureTarget.CUBE & 1 ? TextureTarget.CUBE
    : enabled >> TextureTarget.D3 & 1 ? TextureTarget.D3 : enabled >> TextureTarget.D2 & 1 ? TextureTarget.D2 : TextureTarget.D1;

function environmentOf(mode: number): Environment {
    switch (mode) {
        case GL_REPLACE: return Environment.REPLACE;
        case GL_DECAL: return Environment.DECAL;
        case GL_BLEND: return Environment.BLEND;
        case GL_ADD: return Environment.ADD;
        case GL_COMBINE: return Environment.COMBINE;
        default: return Environment.MODULATE;
    }
}

function combineOf(operation: number): Combine {
    switch (operation) {
        case GL_REPLACE: return Combine.REPLACE;
        case GL_ADD: return Combine.ADD;
        case GL_ADD_SIGNED: return Combine.ADD_SIGNED;
        case GL_INTERPOLATE: return Combine.INTERPOLATE;
        case GL_SUBTRACT: return Combine.SUBTRACT;
        case GL_DOT3_RGB: case GL_DOT3_RGB_EXT: return Combine.DOT3_RGB;
        case GL_DOT3_RGBA: case GL_DOT3_RGBA_EXT: return Combine.DOT3_RGBA;
        default: return Combine.MODULATE;
    }
}

function sourceOf(source: number): number {
    switch (source) {
        case GL_CONSTANT: return CombineSource.CONSTANT;
        case GL_PRIMARY_COLOR: return CombineSource.PRIMARY_COLOR;
        case GL_PREVIOUS: return CombineSource.PREVIOUS;
    }
    const unit = source - GL_TEXTURE0;
    return unit >= 0 && unit < MAX_TEXTURE_COORDS ? CombineSource.TEXTURE0 + unit : CombineSource.TEXTURE;
}

function combineWord(operation: number, sources: Int32Array, operands: Int32Array, scale: number, ofAlpha: boolean): number {
    let word = combineOf(operation) | (scale >= 4 ? 2 : scale >= 2 ? 1 : 0) << COMBINE_SCALE_SHIFT;
    for (let i = 0; i < 3; i++) {
        const operand = operands[i];
        let argument = sourceOf(sources[i]);
        if (ofAlpha || operand === GL_SRC_ALPHA || operand === GL_ONE_MINUS_SRC_ALPHA) argument |= CombineOperand.ALPHA;
        if (operand === GL_ONE_MINUS_SRC_COLOR || operand === GL_ONE_MINUS_SRC_ALPHA) argument |= CombineOperand.INVERTED;
        word |= argument << COMBINE_ARGUMENTS_SHIFT + i * COMBINE_ARGUMENT_BITS;
    }
    return word;
}

function describeUnit(ctx: OpenGLContext, unit: GLTextureUnit, at: number): void {
    if (!unit.enabled) return;
    const target = targetOf(unit.enabled), texture = textureWord(ctx.textures.get(boundTextureStorageId(unit, target)), target);
    if (!texture) return;
    const environment = environmentOf(unit.texEnvMode);
    fragmentKey[at + UnitWord.TEXTURE] = texture | environment << ENVIRONMENT_SHIFT;
    if (environment !== Environment.COMBINE) return;
    fragmentKey[at + UnitWord.COMBINE_RGB] = combineWord(unit.combineRgb, unit.srcRgb, unit.opRgb, unit.rgbScale, false);
    fragmentKey[at + UnitWord.COMBINE_ALPHA] = combineWord(unit.combineAlpha, unit.srcAlpha, unit.opAlpha, unit.alphaScale, true);
}

export function fixedFragmentProgram(ctx: OpenGLContext, hasFixedVertices: boolean): AssembledProgram {
    const { enableFlags, hints, textureUnits } = ctx;
    const units = capabilitiesOf(ctx.offer).limits[GL_MAX_TEXTURE_UNITS][0], length = FragmentWord.UNITS + units * UNIT_WORDS;
    fragmentKey.fill(0, 0, length);
    if (enableFlags.has(GL_FOG)) fragmentKey[FragmentWord.FLAGS] = ctx.fogMode === GL_EXP ? FogMode.EXP : ctx.fogMode === GL_EXP2 ? FogMode.EXP2 : FogMode.LINEAR;
    // Lighting decides by itself whether there is a second colour.
    const sums = hasFixedVertices && enableFlags.has(GL_LIGHTING) ? hints.get(GL_LIGHT_MODEL_COLOR_CONTROL) === GL_SEPARATE_SPECULAR_COLOR : enableFlags.has(GL_COLOR_SUM);
    if (sums) fragmentKey[FragmentWord.FLAGS] |= COLOR_SUM;
    for (let unit = 0; unit < units; unit++) describeUnit(ctx, textureUnits[unit], FragmentWord.UNITS + unit * UNIT_WORDS);
    return fragmentPrograms.get(fragmentKey, length, assembleFragment);
}
