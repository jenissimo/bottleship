/** Built-in functions and `gl_` names of GLSL 1.10 to 1.50, compatibility profile included. */

import type { ShaderStage, TextureOperation, VariableStorage } from "./ast";
import {
    matrixType, TYPE_NAMES, INT, FLOAT, vectorType, type GlslType, type SamplerType, type ScalarName,
    type StructType,
} from "./types";

export interface Overload {
    readonly params: readonly GlslType[];
    readonly returns: GlslType;
    /** Index of a parameter the function writes, or -1. */
    readonly out: number;
    readonly texture: TextureOperation | null;
}

/**
 * `returns(params)`; one capital letter stands for one size of a family in the whole signature.
 * G I U B: scalar to vec4 of float, int, uint, bool. V J K L: the same without the scalar. M: any matrix.
 */
const SIGNATURES: Readonly<Record<string, string>> = {
    radians: "G(G)", degrees: "G(G)", sin: "G(G)", cos: "G(G)", tan: "G(G)", asin: "G(G)", acos: "G(G)",
    atan: "G(G,G) G(G)", sinh: "G(G)", cosh: "G(G)", tanh: "G(G)", asinh: "G(G)", acosh: "G(G)", atanh: "G(G)",
    pow: "G(G,G)", exp: "G(G)", log: "G(G)", exp2: "G(G)", log2: "G(G)", sqrt: "G(G)", inversesqrt: "G(G)",
    abs: "G(G) I(I)", sign: "G(G) I(I)", floor: "G(G)", trunc: "G(G)", round: "G(G)", roundEven: "G(G)", ceil: "G(G)",
    fract: "G(G)", mod: "G(G,G) G(G,float)", modf: "G(G,out G)",
    min: "G(G,G) G(G,float) I(I,I) I(I,int) U(U,U) U(U,uint)",
    max: "G(G,G) G(G,float) I(I,I) I(I,int) U(U,U) U(U,uint)",
    clamp: "G(G,G,G) G(G,float,float) I(I,I,I) I(I,int,int) U(U,U,U) U(U,uint,uint)",
    mix: "G(G,G,G) G(G,G,float) G(G,G,B)", step: "G(G,G) G(float,G)", smoothstep: "G(G,G,G) G(float,float,G)",
    isnan: "B(G)", isinf: "B(G)",
    floatBitsToInt: "I(G)", floatBitsToUint: "U(G)", intBitsToFloat: "G(I)", uintBitsToFloat: "G(U)",
    length: "float(G)", distance: "float(G,G)", dot: "float(G,G)", cross: "vec3(vec3,vec3)", normalize: "G(G)",
    ftransform: "vec4()", faceforward: "G(G,G,G)", reflect: "G(G,G)", refract: "G(G,G,float)",
    matrixCompMult: "M(M,M)",
    outerProduct: "mat2(vec2,vec2) mat3(vec3,vec3) mat4(vec4,vec4) mat2x3(vec3,vec2) mat3x2(vec2,vec3) mat2x4(vec4,vec2)"
        + " mat4x2(vec2,vec4) mat3x4(vec4,vec3) mat4x3(vec3,vec4)",
    transpose: "mat2(mat2) mat3(mat3) mat4(mat4) mat2x3(mat3x2) mat3x2(mat2x3) mat2x4(mat4x2) mat4x2(mat2x4)"
        + " mat3x4(mat4x3) mat4x3(mat3x4)",
    determinant: "float(mat2) float(mat3) float(mat4)", inverse: "mat2(mat2) mat3(mat3) mat4(mat4)",
    lessThan: "L(V,V) L(J,J) L(K,K)", lessThanEqual: "L(V,V) L(J,J) L(K,K)",
    greaterThan: "L(V,V) L(J,J) L(K,K)", greaterThanEqual: "L(V,V) L(J,J) L(K,K)",
    equal: "L(V,V) L(J,J) L(K,K) L(L,L)", notEqual: "L(V,V) L(J,J) L(K,K) L(L,L)",
    any: "bool(L)", all: "bool(L)", not: "L(L)",
    dFdx: "G(G)", dFdy: "G(G)", fwidth: "G(G)",
    noise1: "float(G)", noise2: "vec2(G)", noise3: "vec3(G)", noise4: "vec4(G)",
};

const FAMILIES: Readonly<Record<string, readonly [ScalarName, number]>> = {
    G: ["float", 1], I: ["int", 1], U: ["uint", 1], B: ["bool", 1],
    V: ["float", 2], J: ["int", 2], K: ["uint", 2], L: ["bool", 2],
};

function expandSignature(signature: string): Overload[] {
    const [, returns, list] = /^(\w+)\((.*)\)$/.exec(signature)!;
    const params = list ? list.split(",") : [];
    const names = [returns, ...params.map(param => param.replace("out ", ""))];
    const out = params.findIndex(param => param.startsWith("out "));
    const overload = (resolve: (name: string) => GlslType): Overload => {
        const [result, ...types] = names.map(name => TYPE_NAMES.get(name) ?? resolve(name));
        return { params: types, returns: result, out, texture: null };
    };
    if (names.includes("M")) {
        return [2, 3, 4].flatMap(cols => [2, 3, 4].map(rows => overload(() => matrixType(cols, rows))));
    }
    const generic = names.filter(name => name in FAMILIES);
    if (!generic.length) return [overload(() => FLOAT)];
    const overloads: Overload[] = [];
    for (let size = Math.max(...generic.map(name => FAMILIES[name][1])); size <= 4; size++) {
        overloads.push(overload(name => vectorType(FAMILIES[name][0], size)));
    }
    return overloads;
}

const SAMPLERS = [...TYPE_NAMES.values()].filter((type): type is SamplerType => type.kind === "sampler");

/** Components that address one texel, the array layer included. */
export const coordinateSize = (sampler: SamplerType): number =>
    ({ "1d": 1, "2d": 2, rect: 2, "3d": 3, cube: 3, "1d-array": 2, "2d-array": 3 })[sampler.dim];
/** Components of a derivative or a texel offset. */
export const gradientSize = (sampler: SamplerType): number =>
    ({ "1d": 1, "2d": 2, rect: 2, "3d": 3, cube: 3, "1d-array": 1, "2d-array": 2 })[sampler.dim];

const isArrayed = (sampler: SamplerType): boolean => sampler.dim === "1d-array" || sampler.dim === "2d-array";

function coordinateTypes(sampler: SamplerType, projective: boolean): GlslType[] {
    const size = coordinateSize(sampler);
    if (!projective) {
        // The 1D shadow coordinate is a vec3 whose second component is not used.
        return [vectorType("float", sampler.shadow ? Math.max(3, size + 1) : size)];
    }
    if (sampler.dim === "cube" || isArrayed(sampler)) return [];
    const wide = vectorType("float", 4);
    return sampler.shadow || size === 3 ? [wide] : [vectorType("float", size + 1), wide];
}

function textureOverloads(
    sampler: SamplerType, mode: TextureOperation["mode"], projective: boolean, offset: boolean, widened: boolean,
    stage: ShaderStage,
): Overload[] {
    const { dim, shadow } = sampler;
    const isRect = dim === "rect";
    if (mode === "size") {
        const size = vectorType("int", dim === "cube" ? 2 : coordinateSize(sampler));
        return [{ params: isRect ? [sampler] : [sampler, INT], returns: size, out: -1, texture: { mode, projective, offset, widened } }];
    }
    if (offset && dim === "cube") return [];
    if (mode === "level" && (isRect || shadow && (dim === "cube" || dim === "2d-array"))) return [];
    if (mode === "fetch" && (shadow || dim === "cube")) return [];
    const gradient = vectorType("float", gradientSize(sampler));
    const middle = mode === "level" ? [FLOAT] : mode === "gradient" ? [gradient, gradient] : [];
    const tail = offset ? [vectorType("int", gradientSize(sampler))] : [];
    const returns = !shadow ? vectorType(sampler.scalar, 4) : widened ? vectorType("float", 4) : FLOAT;
    if (mode === "fetch") {
        const coordinate = vectorType("int", coordinateSize(sampler));
        const params = isRect ? [sampler, coordinate, ...tail] : [sampler, coordinate, INT, ...tail];
        return [{ params, returns, out: -1, texture: { mode, projective, offset, widened } }];
    }
    return coordinateTypes(sampler, projective).flatMap(coordinate => {
        const params = [sampler, coordinate, ...middle, ...tail];
        const overloads: Overload[] = [{ params, returns, out: -1, texture: { mode, projective, offset, widened } }];
        if (mode === "implicit" && stage === "fragment" && !isRect && !(shadow && dim === "2d-array")) {
            overloads.push({
                params: [...params, FLOAT], returns, out: -1, texture: { mode: "bias", projective, offset, widened },
            });
        }
        return overloads;
    });
}

const LEGACY_DIMS: Readonly<Record<string, SamplerType["dim"]>> = {
    "1D": "1d", "2D": "2d", "3D": "3d", Cube: "cube", "2DRect": "rect", "1DArray": "1d-array", "2DArray": "2d-array",
};

function textureFunction(name: string, stage: ShaderStage): Overload[] {
    const legacy = /^(texture|shadow|texelFetch|textureSize)(1DArray|2DArray|2DRect|1D|2D|3D|Cube)(Proj)?(Lod|Grad)?(Offset)?(?:ARB|EXT)?$/.exec(name);
    const current = /^(texture|texelFetch|textureSize)(Proj)?(Lod|Grad)?(Offset)?$/.exec(name);
    const [base, projective, detail, offset] = legacy
        ? [legacy[1], legacy[3], legacy[4], legacy[5]] : current ? current.slice(1) : [];
    if (base === undefined) return [];
    const mode = base === "texelFetch" ? "fetch" : base === "textureSize" ? "size"
        : detail === "Lod" ? "level" : detail === "Grad" ? "gradient" : "implicit";
    if ((mode === "fetch" || mode === "size") && (projective || detail)) return [];
    const samplers = !legacy ? SAMPLERS : SAMPLERS.filter(sampler =>
        sampler.dim === LEGACY_DIMS[legacy[2]] && sampler.shadow === (base === "shadow"));
    return samplers.flatMap(sampler => textureOverloads(sampler, mode, !!projective, !!offset, !!legacy, stage));
}

/** Overloads of a built-in function; empty when there is no such function. */
export function builtinOverloads(name: string, stage: ShaderStage): readonly Overload[] {
    const key = `${stage} ${name}`;
    let overloads = overloadCache.get(key);
    if (!overloads) {
        overloads = Object.hasOwn(SIGNATURES, name)
            ? SIGNATURES[name].split(" ").reduce<string[]>((list, part) => {
                // "out G" contains the separator.
                if (list.length && !list[list.length - 1].endsWith(")")) list[list.length - 1] += ` ${part}`;
                else list.push(part);
                return list;
            }, []).flatMap(expandSignature)
            : textureFunction(name, stage);
        overloadCache.set(key, overloads);
    }
    return overloads;
}
/** @transient(expansion of the constant tables above) */
const overloadCache = new Map<string, readonly Overload[]>();

export interface GlslLimits {
    readonly MaxLights: number;
    readonly MaxClipPlanes: number;
    readonly MaxTextureUnits: number;
    readonly MaxTextureCoords: number;
    readonly MaxVertexAttribs: number;
    readonly MaxVertexUniformComponents: number;
    readonly MaxVaryingFloats: number;
    readonly MaxVertexTextureImageUnits: number;
    readonly MaxCombinedTextureImageUnits: number;
    readonly MaxTextureImageUnits: number;
    readonly MaxFragmentUniformComponents: number;
    readonly MaxDrawBuffers: number;
    readonly MaxClipDistances: number;
    readonly MaxVaryingComponents: number;
    readonly MaxVertexOutputComponents: number;
    readonly MaxFragmentInputComponents: number;
}

export const DEFAULT_LIMITS: GlslLimits = {
    MaxLights: 8, MaxClipPlanes: 6, MaxTextureUnits: 8, MaxTextureCoords: 8, MaxVertexAttribs: 16,
    MaxVertexUniformComponents: 4096, MaxVaryingFloats: 60, MaxVertexTextureImageUnits: 16,
    MaxCombinedTextureImageUnits: 32, MaxTextureImageUnits: 16, MaxFragmentUniformComponents: 4096, MaxDrawBuffers: 8,
    MaxClipDistances: 8, MaxVaryingComponents: 60, MaxVertexOutputComponents: 64, MaxFragmentInputComponents: 64,
};

const STRUCTS: Readonly<Record<string, string>> = {
    gl_DepthRangeParameters: "float near; float far; float diff",
    gl_PointParameters: "float size; float sizeMin; float sizeMax; float fadeThresholdSize; float distanceConstantAttenuation;"
        + " float distanceLinearAttenuation; float distanceQuadraticAttenuation",
    gl_MaterialParameters: "vec4 emission; vec4 ambient; vec4 diffuse; vec4 specular; float shininess",
    gl_LightSourceParameters: "vec4 ambient; vec4 diffuse; vec4 specular; vec4 position; vec4 halfVector; vec3 spotDirection;"
        + " float spotExponent; float spotCutoff; float spotCosCutoff; float constantAttenuation; float linearAttenuation;"
        + " float quadraticAttenuation",
    gl_LightModelParameters: "vec4 ambient",
    gl_LightModelProducts: "vec4 sceneColor",
    gl_LightProducts: "vec4 ambient; vec4 diffuse; vec4 specular",
    gl_FogParameters: "vec4 color; float density; float start; float end; float scale",
};

const matrixFamily = (name: string, spec: string): Record<string, string> => ({
    [name]: spec, [`${name}Inverse`]: spec, [`${name}Transpose`]: spec, [`${name}InverseTranspose`]: spec,
});

/** Fixed-function state a shader can read; the module fills these like ordinary uniforms. */
const UNIFORMS: Readonly<Record<string, string>> = {
    ...matrixFamily("gl_ModelViewMatrix", "mat4"), ...matrixFamily("gl_ProjectionMatrix", "mat4"),
    ...matrixFamily("gl_ModelViewProjectionMatrix", "mat4"), ...matrixFamily("gl_TextureMatrix", "mat4[MaxTextureCoords]"),
    gl_NormalMatrix: "mat3", gl_NormalScale: "float", gl_DepthRange: "gl_DepthRangeParameters",
    gl_ClipPlane: "vec4[MaxClipPlanes]", gl_Point: "gl_PointParameters",
    gl_FrontMaterial: "gl_MaterialParameters", gl_BackMaterial: "gl_MaterialParameters",
    gl_LightSource: "gl_LightSourceParameters[MaxLights]", gl_LightModel: "gl_LightModelParameters",
    gl_FrontLightModelProduct: "gl_LightModelProducts", gl_BackLightModelProduct: "gl_LightModelProducts",
    gl_FrontLightProduct: "gl_LightProducts[MaxLights]", gl_BackLightProduct: "gl_LightProducts[MaxLights]",
    gl_TextureEnvColor: "vec4[MaxTextureUnits]",
    gl_EyePlaneS: "vec4[MaxTextureCoords]", gl_EyePlaneT: "vec4[MaxTextureCoords]",
    gl_EyePlaneR: "vec4[MaxTextureCoords]", gl_EyePlaneQ: "vec4[MaxTextureCoords]",
    gl_ObjectPlaneS: "vec4[MaxTextureCoords]", gl_ObjectPlaneT: "vec4[MaxTextureCoords]",
    gl_ObjectPlaneR: "vec4[MaxTextureCoords]", gl_ObjectPlaneQ: "vec4[MaxTextureCoords]",
    gl_Fog: "gl_FogParameters",
};

const VERTEX_INPUTS: Readonly<Record<string, string>> = {
    gl_Vertex: "vec4", gl_Normal: "vec3", gl_Color: "vec4", gl_SecondaryColor: "vec4", gl_FogCoord: "float",
    gl_MultiTexCoord0: "vec4", gl_MultiTexCoord1: "vec4", gl_MultiTexCoord2: "vec4", gl_MultiTexCoord3: "vec4",
    gl_MultiTexCoord4: "vec4", gl_MultiTexCoord5: "vec4", gl_MultiTexCoord6: "vec4", gl_MultiTexCoord7: "vec4",
    gl_VertexID: "int", gl_InstanceID: "int", gl_InstanceIDARB: "int",
};
const VERTEX_OUTPUTS: Readonly<Record<string, string>> = {
    gl_Position: "vec4", gl_PointSize: "float", gl_ClipVertex: "vec4", gl_ClipDistance: "float[]",
    gl_FrontColor: "vec4", gl_BackColor: "vec4", gl_FrontSecondaryColor: "vec4", gl_BackSecondaryColor: "vec4",
    gl_TexCoord: "vec4[]", gl_FogFragCoord: "float",
};
const FRAGMENT_INPUTS: Readonly<Record<string, string>> = {
    gl_FragCoord: "vec4", gl_FrontFacing: "bool", gl_PointCoord: "vec2", gl_ClipDistance: "float[]",
    gl_Color: "vec4", gl_SecondaryColor: "vec4", gl_TexCoord: "vec4[]", gl_FogFragCoord: "float",
};
const FRAGMENT_OUTPUTS: Readonly<Record<string, string>> = {
    gl_FragColor: "vec4", gl_FragData: "vec4[MaxDrawBuffers]", gl_FragDepth: "float",
};

/** Generic attribute each fixed-function array shares its slot with, as NVIDIA drivers do. */
export const LEGACY_ATTRIBUTE_LOCATIONS: Readonly<Record<string, number>> = {
    gl_Vertex: 0, gl_Normal: 2, gl_Color: 3, gl_SecondaryColor: 4, gl_FogCoord: 5,
    gl_MultiTexCoord0: 8, gl_MultiTexCoord1: 9, gl_MultiTexCoord2: 10, gl_MultiTexCoord3: 11,
    gl_MultiTexCoord4: 12, gl_MultiTexCoord5: 13, gl_MultiTexCoord6: 14, gl_MultiTexCoord7: 15,
};

/** @transient(built once from the constant table above) */
const structTypes = new Map<string, StructType>();

export function builtinType(spec: string, limits: GlslLimits): GlslType {
    const [, name, , size] = /^(\w+)(\[(\w*)\])?$/.exec(spec)!;
    let type = TYPE_NAMES.get(name) ?? structTypes.get(name);
    if (!type) {
        const fields = STRUCTS[name].split(";").map(field => {
            const [fieldType, fieldName] = field.trim().split(" ");
            return { name: fieldName, type: TYPE_NAMES.get(fieldType)! };
        });
        const struct: StructType = { kind: "struct", name, fields };
        structTypes.set(name, struct);
        type = struct;
    }
    if (size === undefined) return type;
    return { kind: "array", element: type, length: size ? limits[size as keyof GlslLimits] : null };
}

export const isBuiltinStruct = (name: string): boolean => Object.hasOwn(STRUCTS, name);

export interface BuiltinVariable { readonly type: string; readonly storage: VariableStorage }

export function builtinVariable(name: string, stage: ShaderStage): BuiltinVariable | null {
    const tables: readonly (readonly [Readonly<Record<string, string>>, VariableStorage])[] = stage === "vertex"
        ? [[VERTEX_INPUTS, "in"], [VERTEX_OUTPUTS, "out"], [UNIFORMS, "uniform"]]
        : [[FRAGMENT_INPUTS, "in"], [FRAGMENT_OUTPUTS, "out"], [UNIFORMS, "uniform"]];
    for (const [table, storage] of tables) if (Object.hasOwn(table, name)) return { type: table[name], storage };
    return null;
}

/** `gl_Max…` constants. */
export function builtinConstant(name: string, limits: GlslLimits): number | null {
    const key = name.slice(3);
    return name.startsWith("gl_") && Object.hasOwn(limits, key) ? limits[key as keyof GlslLimits] : null;
}

const CONVERSION_COST: Readonly<Partial<Record<string, number>>> = {
    "int float": 1, "uint float": 1,
    // Added in 4.00; drivers take it in older shaders and warn.
    "int uint": 4,
};

/** Cost of the implicit conversion, 0 for the same type and null when there is none. */
export function conversionCost(from: GlslType, to: GlslType): number | null {
    if (from === to) return 0;
    if (from.kind === "scalar" && to.kind === "scalar" || from.kind === "vector" && to.kind === "vector" && from.size === to.size) {
        return CONVERSION_COST[`${from.scalar} ${(to as typeof from).scalar}`] ?? null;
    }
    return null;
}

/** The scalar both operands of an arithmetic operator convert to, or null. */
export function commonScalar(a: ScalarName, b: ScalarName): ScalarName | null {
    if (a === b) return a;
    if (a === "bool" || b === "bool") return null;
    return a === "float" || b === "float" ? "float" : "uint";
}
