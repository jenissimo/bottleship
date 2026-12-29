/**
 * glPushAttrib and glPushClientAttrib. A record keeps a group under the names that its state has in
 * the context, so one copy serves both directions. The first push to a depth makes the record of
 * that depth, and all later ones write over it.
 */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { freeIfUnused, heldBuffers } from "./buffers";
import { textureUnitsOf } from "./capabilities";
import {
    GL_ALPHA_TEST, GL_BLEND, GL_CLIP_PLANE0, GL_COLOR_LOGIC_OP, GL_COLOR_MATERIAL, GL_COLOR_SUM, GL_CULL_FACE, GL_DEPTH_TEST, GL_DITHER, GL_FOG, GL_FOG_HINT, GL_FRAGMENT_PROGRAM,
    GL_INVALID_OPERATION, GL_LIGHT0, GL_LIGHTING, GL_LIGHT_MODEL_COLOR_CONTROL, GL_LIGHT_MODEL_LOCAL_VIEWER, GL_LIGHT_MODEL_TWO_SIDE, GL_LINE_SMOOTH, GL_LINE_SMOOTH_HINT,
    GL_LINE_STIPPLE, GL_MULTISAMPLE, GL_NORMALIZE, GL_PERSPECTIVE_CORRECTION_HINT, GL_POINT_SMOOTH, GL_POINT_SMOOTH_HINT, GL_POLYGON_OFFSET_FILL, GL_POLYGON_OFFSET_LINE,
    GL_POLYGON_OFFSET_POINT, GL_POLYGON_SMOOTH, GL_POLYGON_SMOOTH_HINT, GL_POLYGON_STIPPLE, GL_RESCALE_NORMAL, GL_SAMPLE_ALPHA_TO_COVERAGE, GL_SAMPLE_COVERAGE, GL_SCISSOR_TEST,
    GL_STACK_OVERFLOW, GL_STACK_UNDERFLOW, GL_STENCIL_TEST, GL_TEXTURE_COMPRESSION_HINT, GL_VERTEX_PROGRAM, MAX_ATTRIBUTE_STACK_DEPTH,
} from "./constants";
import {
    applyColorMaterial, textureStorageId, type GLArrayPointer, type GLLightState, type GLTextureGeneration, type GLTextureUnit, type OpenGLContext,
} from "./context";
import { restoreBuffers } from "./framebuffers";
import {
    ARRAY_BUFFER_SLOT, createVertexArray, fail, PIXEL_PACK_BUFFER_SLOT, PIXEL_UNPACK_BUFFER_SLOT, useVertexArray, type GLBuffer, type GLVertexArray,
} from "./objects";
import { setViewport } from "./state";
import { copyParameters, createTexture, parametersOf, sameParameters, TEXTURE_TARGETS, type GLTextureParameters } from "./texture-object";

// ---- What the groups have

const enum Group {
    CURRENT = 0x1, POINT = 0x2, LINE = 0x4, POLYGON = 0x8, POLYGON_STIPPLE = 0x10, PIXEL_MODE = 0x20, LIGHTING = 0x40, FOG = 0x80, DEPTH_BUFFER = 0x100,
    ACCUM_BUFFER = 0x200, STENCIL_BUFFER = 0x400, VIEWPORT = 0x800, TRANSFORM = 0x1000, ENABLE = 0x2000, COLOR_BUFFER = 0x4000, HINT = 0x8000,
    EVAL = 0x10000, LIST = 0x20000, TEXTURE = 0x40000, SCISSOR = 0x80000, MULTISAMPLE = 0x20000000,
}

/** Fields of the context that a record has as well. */
export const ATTRIBUTE_NAMES = [
    "currentColor", "currentSecondaryColor", "currentNormal", "currentIndex", "currentFogCoord", "currentTexCoord", "edgeFlag",
    "rasterPosX", "rasterPosY", "rasterPosZ", "rasterPosW", "rasterPosValid", "rasterColor", "rasterSecondaryColor", "rasterIndex", "rasterTexCoord", "rasterDistance",
    "pointSize", "lineWidth", "lineStippleFactor", "lineStipplePattern",
    "cullFace", "frontFace", "polygonModeFront", "polygonModeBack", "polygonOffsetFactor", "polygonOffsetUnits", "polygonStipple",
    "pixelTransfer", "pixelZoomX", "pixelZoomY", "readBuffer",
    "shadeModel", "lights", "lightModelAmbient", "colorMaterialFace", "colorMaterialParam",
    "materialFrontAmbient", "materialFrontDiffuse", "materialFrontSpecular", "materialFrontEmission", "materialFrontShininess", "materialFrontIndexes",
    "materialBackAmbient", "materialBackDiffuse", "materialBackSpecular", "materialBackEmission", "materialBackShininess", "materialBackIndexes",
    "fogMode", "fogCoordSource", "fogDensity", "fogStart", "fogEnd", "fogColor",
    "depthFunc", "depthMask", "clearDepth", "clearAccum",
    "stencilFunc", "stencilRef", "stencilMask", "stencilFail", "stencilZFail", "stencilZPass", "stencilWriteMask", "stencilBack", "clearStencil",
    "viewportX", "viewportY", "viewportW", "viewportH", "viewportFromGuest", "depthRangeNear", "depthRangeFar",
    "matrixMode", "clipPlanes",
    "alphaFunc", "alphaRef", "blendSrc", "blendDst", "blendSrcAlpha", "blendDstAlpha", "blendEquationRgb", "blendEquationAlpha", "blendColor", "logicOp",
    "colorMaskR", "colorMaskG", "colorMaskB", "colorMaskA", "clearR", "clearG", "clearB", "clearA", "clearIndex", "indexMask", "drawBuffer",
    "mapGrid", "listBase", "textureUnits", "textureGeneration", "activeTextureUnit",
    "scissorX", "scissorY", "scissorW", "scissorH", "scissorFromGuest", "sampleCoverage", "sampleCoverageInvert",
] as const satisfies readonly (keyof OpenGLContext)[];
type SharedState = Pick<OpenGLContext, (typeof ATTRIBUTE_NAMES)[number]>;

export interface GLAttributeRecord extends SharedState {
    mask: number;
    /** Texture units that the context had. */
    units: number;
    /** By CAPABILITIES. */
    enabled: Uint8Array;
    /** By HINTS, -1 for one that nobody has set. */
    hintValues: Int32Array;
    /** Of the generic attributes. */
    attributeBits: Uint32Array;
    attributeClasses: Uint8Array;
    /** Of the bound textures, TEXTURE_TARGETS for each unit. */
    textureParameters: GLTextureParameters[];
}

export interface GLAttributeStack {
    depth: number;
    readonly records: GLAttributeRecord[];
}

const several = (first: number, count: number, group: Group) => Array.from({ length: count }, (_, i): [number, Group] => [first + i, group]);

/** What glEnable switches for all texture units together, with the group that has it next to GL_ENABLE_BIT.
 *  Saved states count on the places, so a new one goes to the end. */
const CAPABILITIES: readonly (readonly [capability: number, group: number])[] = [
    [GL_ALPHA_TEST, Group.COLOR_BUFFER], [GL_BLEND, Group.COLOR_BUFFER], [GL_COLOR_LOGIC_OP, Group.COLOR_BUFFER], [GL_DITHER, Group.COLOR_BUFFER],
    [0x0BF1, Group.COLOR_BUFFER], // GL_INDEX_LOGIC_OP
    ...several(GL_CLIP_PLANE0, 6, Group.TRANSFORM), [GL_NORMALIZE, Group.TRANSFORM], [GL_RESCALE_NORMAL, Group.TRANSFORM],
    [GL_COLOR_MATERIAL, Group.LIGHTING], [GL_LIGHTING, Group.LIGHTING], ...several(GL_LIGHT0, 8, Group.LIGHTING),
    [GL_CULL_FACE, Group.POLYGON], [GL_POLYGON_SMOOTH, Group.POLYGON],
    [GL_POLYGON_OFFSET_FILL, Group.POLYGON], [GL_POLYGON_OFFSET_LINE, Group.POLYGON], [GL_POLYGON_OFFSET_POINT, Group.POLYGON],
    [GL_POLYGON_STIPPLE, Group.POLYGON | Group.POLYGON_STIPPLE],
    [GL_DEPTH_TEST, Group.DEPTH_BUFFER], [GL_STENCIL_TEST, Group.STENCIL_BUFFER], [GL_SCISSOR_TEST, Group.SCISSOR], [GL_FOG, Group.FOG],
    [GL_LINE_SMOOTH, Group.LINE], [GL_LINE_STIPPLE, Group.LINE], [GL_POINT_SMOOTH, Group.POINT],
    [GL_MULTISAMPLE, Group.MULTISAMPLE], [GL_SAMPLE_ALPHA_TO_COVERAGE, Group.MULTISAMPLE], [GL_SAMPLE_COVERAGE, Group.MULTISAMPLE],
    [0x809F, Group.MULTISAMPLE], // GL_SAMPLE_ALPHA_TO_ONE
    // GL_AUTO_NORMAL and the maps of the evaluators
    [0x0D80, Group.EVAL], ...several(0x0D90, 9, Group.EVAL), ...several(0x0DB0, 9, Group.EVAL),
    [GL_COLOR_SUM, Group.FOG],
    [GL_VERTEX_PROGRAM, 0], [GL_FRAGMENT_PROGRAM, 0],
    [0x8642, 0], [0x8643, 0], // GL_VERTEX_PROGRAM_POINT_SIZE, GL_VERTEX_PROGRAM_TWO_SIDE
    [0x8861, Group.POINT], [0x864F, Group.DEPTH_BUFFER], [0x8910, Group.STENCIL_BUFFER], // GL_POINT_SPRITE, GL_DEPTH_CLAMP, GL_STENCIL_TEST_TWO_SIDE_EXT
];

/** Groups with a switch among them. */
const SWITCH_GROUPS = CAPABILITIES.reduce((groups, [, group]) => groups | group, Group.ENABLE);

/** What the context keeps in `hints`. Saved states count on the places here too. */
const HINTS: readonly (readonly [name: number, group: Group])[] = [
    [GL_PERSPECTIVE_CORRECTION_HINT, Group.HINT], [GL_POINT_SMOOTH_HINT, Group.HINT], [GL_LINE_SMOOTH_HINT, Group.HINT], [GL_POLYGON_SMOOTH_HINT, Group.HINT],
    [GL_FOG_HINT, Group.HINT], [GL_TEXTURE_COMPRESSION_HINT, Group.HINT], [0x8192, Group.HINT], [0x8B8B, Group.HINT], // GL_GENERATE_MIPMAP_HINT, GL_FRAGMENT_SHADER_DERIVATIVE_HINT
    [GL_LIGHT_MODEL_TWO_SIDE, Group.LIGHTING], [GL_LIGHT_MODEL_LOCAL_VIEWER, Group.LIGHTING], [GL_LIGHT_MODEL_COLOR_CONTROL, Group.LIGHTING],
];

// ---- The copy

// One function for each kind of array: a shared one makes every access of the loop look its kind up.
function copyFloats(to: Float32Array, from: Float32Array): void {
    for (let i = 0; i < from.length; i++) to[i] = from[i];
}

function copyIntegers(to: Int32Array, from: Int32Array): void {
    for (let i = 0; i < from.length; i++) to[i] = from[i];
}

function copyNames(to: number[], from: readonly number[]): void {
    for (let i = 0; i < from.length; i++) to[i] = from[i];
}

function copyLight(to: GLLightState, from: GLLightState): void {
    copyFloats(to.ambient, from.ambient);
    copyFloats(to.diffuse, from.diffuse);
    copyFloats(to.specular, from.specular);
    copyFloats(to.position, from.position);
    copyFloats(to.spotDirection, from.spotDirection);
    to.spotExponent = from.spotExponent;
    to.spotCutoff = from.spotCutoff;
    to.constantAttenuation = from.constantAttenuation;
    to.linearAttenuation = from.linearAttenuation;
    to.quadraticAttenuation = from.quadraticAttenuation;
}

function copyUnit(to: GLTextureUnit, from: GLTextureUnit): void {
    copyNames(to.bound, from.bound);
    to.texEnvMode = from.texEnvMode;
    copyFloats(to.envColor, from.envColor);
    to.combineRgb = from.combineRgb;
    to.combineAlpha = from.combineAlpha;
    copyIntegers(to.srcRgb, from.srcRgb);
    copyIntegers(to.srcAlpha, from.srcAlpha);
    copyIntegers(to.opRgb, from.opRgb);
    copyIntegers(to.opAlpha, from.opAlpha);
    to.rgbScale = from.rgbScale;
    to.alphaScale = from.alphaScale;
    to.lodBias = from.lodBias;
}

function copyGeneration(to: GLTextureGeneration, from: GLTextureGeneration): void {
    for (let i = 0; i < from.coordinates.length; i++) {
        const target = to.coordinates[i], source = from.coordinates[i];
        target.mode = source.mode;
        copyFloats(target.objectPlane, source.objectPlane);
        copyFloats(target.eyePlane, source.eyePlane);
    }
}

function copyCurrent(to: SharedState, from: SharedState): void {
    copyFloats(to.currentColor, from.currentColor);
    copyFloats(to.currentSecondaryColor, from.currentSecondaryColor);
    copyFloats(to.currentNormal, from.currentNormal);
    for (let i = 0; i < from.currentTexCoord.length; i++) {
        copyFloats(to.currentTexCoord[i], from.currentTexCoord[i]);
        copyFloats(to.rasterTexCoord[i], from.rasterTexCoord[i]);
    }
    to.currentIndex = from.currentIndex;
    to.currentFogCoord = from.currentFogCoord;
    to.edgeFlag = from.edgeFlag;
    to.rasterPosX = from.rasterPosX;
    to.rasterPosY = from.rasterPosY;
    to.rasterPosZ = from.rasterPosZ;
    to.rasterPosW = from.rasterPosW;
    to.rasterPosValid = from.rasterPosValid;
    copyFloats(to.rasterColor, from.rasterColor);
    copyFloats(to.rasterSecondaryColor, from.rasterSecondaryColor);
    to.rasterIndex = from.rasterIndex;
    to.rasterDistance = from.rasterDistance;
}

function copyLighting(to: SharedState, from: SharedState): void {
    to.shadeModel = from.shadeModel;
    for (let i = 0; i < from.lights.length; i++) copyLight(to.lights[i], from.lights[i]);
    copyFloats(to.lightModelAmbient, from.lightModelAmbient);
    to.colorMaterialFace = from.colorMaterialFace;
    to.colorMaterialParam = from.colorMaterialParam;
    copyFloats(to.materialFrontAmbient, from.materialFrontAmbient);
    copyFloats(to.materialFrontDiffuse, from.materialFrontDiffuse);
    copyFloats(to.materialFrontSpecular, from.materialFrontSpecular);
    copyFloats(to.materialFrontEmission, from.materialFrontEmission);
    copyFloats(to.materialFrontIndexes, from.materialFrontIndexes);
    to.materialFrontShininess = from.materialFrontShininess;
    copyFloats(to.materialBackAmbient, from.materialBackAmbient);
    copyFloats(to.materialBackDiffuse, from.materialBackDiffuse);
    copyFloats(to.materialBackSpecular, from.materialBackSpecular);
    copyFloats(to.materialBackEmission, from.materialBackEmission);
    copyFloats(to.materialBackIndexes, from.materialBackIndexes);
    to.materialBackShininess = from.materialBackShininess;
}

function copyPolygon(to: SharedState, from: SharedState): void {
    to.cullFace = from.cullFace;
    to.frontFace = from.frontFace;
    to.polygonModeFront = from.polygonModeFront;
    to.polygonModeBack = from.polygonModeBack;
    to.polygonOffsetFactor = from.polygonOffsetFactor;
    to.polygonOffsetUnits = from.polygonOffsetUnits;
}

function copyFog(to: SharedState, from: SharedState): void {
    to.fogMode = from.fogMode;
    to.fogCoordSource = from.fogCoordSource;
    to.fogDensity = from.fogDensity;
    to.fogStart = from.fogStart;
    to.fogEnd = from.fogEnd;
    copyFloats(to.fogColor, from.fogColor);
}

function copyStencil(to: SharedState, from: SharedState): void {
    to.stencilFunc = from.stencilFunc;
    to.stencilRef = from.stencilRef;
    to.stencilMask = from.stencilMask;
    to.stencilFail = from.stencilFail;
    to.stencilZFail = from.stencilZFail;
    to.stencilZPass = from.stencilZPass;
    to.stencilWriteMask = from.stencilWriteMask;
    const target = to.stencilBack, source = from.stencilBack;
    target.func = source.func;
    target.ref = source.ref;
    target.mask = source.mask;
    target.fail = source.fail;
    target.zFail = source.zFail;
    target.zPass = source.zPass;
    target.writeMask = source.writeMask;
    to.clearStencil = from.clearStencil;
}

function copyViewport(to: SharedState, from: SharedState): void {
    to.viewportX = from.viewportX;
    to.viewportY = from.viewportY;
    to.viewportW = from.viewportW;
    to.viewportH = from.viewportH;
    to.viewportFromGuest = from.viewportFromGuest;
    to.depthRangeNear = from.depthRangeNear;
    to.depthRangeFar = from.depthRangeFar;
}

function copyColorBuffer(to: SharedState, from: SharedState): void {
    to.alphaFunc = from.alphaFunc;
    to.alphaRef = from.alphaRef;
    to.blendSrc = from.blendSrc;
    to.blendDst = from.blendDst;
    to.blendSrcAlpha = from.blendSrcAlpha;
    to.blendDstAlpha = from.blendDstAlpha;
    to.blendEquationRgb = from.blendEquationRgb;
    to.blendEquationAlpha = from.blendEquationAlpha;
    copyFloats(to.blendColor, from.blendColor);
    to.logicOp = from.logicOp;
    to.colorMaskR = from.colorMaskR;
    to.colorMaskG = from.colorMaskG;
    to.colorMaskB = from.colorMaskB;
    to.colorMaskA = from.colorMaskA;
    to.clearR = from.clearR;
    to.clearG = from.clearG;
    to.clearB = from.clearB;
    to.clearA = from.clearA;
    to.clearIndex = from.clearIndex;
    to.indexMask = from.indexMask;
    to.drawBuffer = from.drawBuffer;
}

/** Everything that lies under the same name on both sides. Which texture units take part is up to the caller. */
function copyGroups(to: SharedState, from: SharedState, mask: number, units: number): void {
    if (mask & Group.CURRENT) copyCurrent(to, from);
    if (mask & Group.POINT) to.pointSize = from.pointSize;
    if (mask & Group.LINE) {
        to.lineWidth = from.lineWidth;
        to.lineStippleFactor = from.lineStippleFactor;
        to.lineStipplePattern = from.lineStipplePattern;
    }
    if (mask & Group.POLYGON) copyPolygon(to, from);
    if (mask & Group.POLYGON_STIPPLE) to.polygonStipple.set(from.polygonStipple);
    if (mask & Group.PIXEL_MODE) {
        copyFloats(to.pixelTransfer, from.pixelTransfer);
        to.pixelZoomX = from.pixelZoomX;
        to.pixelZoomY = from.pixelZoomY;
        to.readBuffer = from.readBuffer;
    }
    if (mask & Group.LIGHTING) copyLighting(to, from);
    if (mask & Group.FOG) copyFog(to, from);
    if (mask & Group.DEPTH_BUFFER) {
        to.depthFunc = from.depthFunc;
        to.depthMask = from.depthMask;
        to.clearDepth = from.clearDepth;
    }
    if (mask & Group.ACCUM_BUFFER) copyFloats(to.clearAccum, from.clearAccum);
    if (mask & Group.STENCIL_BUFFER) copyStencil(to, from);
    if (mask & Group.VIEWPORT) copyViewport(to, from);
    if (mask & Group.TRANSFORM) {
        to.matrixMode = from.matrixMode;
        to.clipPlanes.set(from.clipPlanes);
    }
    if (mask & Group.COLOR_BUFFER) copyColorBuffer(to, from);
    if (mask & Group.EVAL) to.mapGrid.set(from.mapGrid);
    if (mask & Group.LIST) to.listBase = from.listBase;
    if (mask & Group.SCISSOR) {
        to.scissorX = from.scissorX;
        to.scissorY = from.scissorY;
        to.scissorW = from.scissorW;
        to.scissorH = from.scissorH;
        to.scissorFromGuest = from.scissorFromGuest;
    }
    if (mask & Group.MULTISAMPLE) {
        to.sampleCoverage = from.sampleCoverage;
        to.sampleCoverageInvert = from.sampleCoverageInvert;
    }
    if (mask & (Group.TEXTURE | Group.ENABLE)) for (let i = 0; i < units; i++) {
        to.textureUnits[i].enabled = from.textureUnits[i].enabled;
        if (i < from.textureGeneration.length) to.textureGeneration[i].enabled = from.textureGeneration[i].enabled;
    }
    if (mask & Group.TEXTURE) {
        to.activeTextureUnit = from.activeTextureUnit;
        for (let i = 0; i < units; i++) {
            copyUnit(to.textureUnits[i], from.textureUnits[i]);
            if (i < from.textureGeneration.length) copyGeneration(to.textureGeneration[i], from.textureGeneration[i]);
        }
    }
}

// ---- What lies elsewhere in the context

/** A texture object that nobody has touched. */
const UNTOUCHED: Readonly<GLTextureParameters> = createTexture(0, null);

function createRecord(ctx: OpenGLContext): GLAttributeRecord {
    const { attributeBits, attributeClasses } = ctx.objects;
    return structuredClone({
        ...Object.fromEntries(ATTRIBUTE_NAMES.map(name => [name, ctx[name]])) as unknown as SharedState,
        mask: 0, units: 0,
        enabled: new Uint8Array(CAPABILITIES.length), hintValues: new Int32Array(HINTS.length),
        attributeBits, attributeClasses,
        textureParameters: Array.from({ length: ctx.textureUnits.length * TEXTURE_TARGETS }, () => parametersOf(UNTOUCHED)),
    });
}

function saveTextures({ textures }: OpenGLContext, { units, textureUnits, textureParameters }: GLAttributeRecord): void {
    for (let i = 0; i < units; i++) for (let target = 0; target < TEXTURE_TARGETS; target++) {
        const texture = textures.get(textureStorageId(textureUnits[i].bound[target], target));
        copyParameters(textureParameters[i * TEXTURE_TARGETS + target], texture ?? UNTOUCHED);
    }
}

/** The textures bound when the group was saved get their parameters back. One deleted since then is no longer bound. */
function restoreTextures(ctx: OpenGLContext, { units, textureParameters }: GLAttributeRecord): void {
    for (let i = 0; i < units; i++) for (let target = 0; target < TEXTURE_TARGETS; target++) {
        const { bound } = ctx.textureUnits[i], texture = ctx.textures.get(textureStorageId(bound[target], target));
        const saved = textureParameters[i * TEXTURE_TARGETS + target];
        if (!texture) bound[target] = 0;
        else if (!sameParameters(texture, saved)) ctx.commands.textureChanges.define(texture, () => { copyParameters(texture, saved); });
    }
}

function restoreSwitches({ enableFlags, hints }: OpenGLContext, { enabled, hintValues }: GLAttributeRecord, mask: number): void {
    if (mask & SWITCH_GROUPS) for (let i = 0; i < CAPABILITIES.length; i++) {
        const [capability, group] = CAPABILITIES[i];
        if (!((group | Group.ENABLE) & mask) || enableFlags.has(capability) === (enabled[i] !== 0)) continue;
        if (enabled[i]) enableFlags.add(capability);
        else enableFlags.delete(capability);
    }
    if (mask & (Group.HINT | Group.LIGHTING)) for (let i = 0; i < HINTS.length; i++) {
        const [name, group] = HINTS[i];
        if (!(group & mask)) continue;
        if (hintValues[i] < 0) hints.delete(name);
        else hints.set(name, hintValues[i]);
    }
}

function pushAttributes(ctx: OpenGLContext, mask: number): number {
    const { attributeStack, enableFlags, hints, objects } = ctx, { depth, records } = attributeStack;
    if (ctx.immediateMode) return fail(ctx, GL_INVALID_OPERATION);
    if (depth === MAX_ATTRIBUTE_STACK_DEPTH) return fail(ctx, GL_STACK_OVERFLOW);
    const record = records[depth] ??= createRecord(ctx);
    attributeStack.depth++;
    record.mask = mask;
    record.units = textureUnitsOf(ctx.offer);
    copyGroups(record, ctx, mask, record.units);
    if (mask & SWITCH_GROUPS) for (let i = 0; i < CAPABILITIES.length; i++) if ((CAPABILITIES[i][1] | Group.ENABLE) & mask) record.enabled[i] = enableFlags.has(CAPABILITIES[i][0]) ? 1 : 0;
    if (mask & (Group.HINT | Group.LIGHTING)) for (let i = 0; i < HINTS.length; i++) record.hintValues[i] = hints.get(HINTS[i][0]) ?? -1;
    if (mask & Group.TEXTURE) saveTextures(ctx, record);
    if (mask & Group.CURRENT) {
        record.attributeBits.set(objects.attributeBits);
        record.attributeClasses.set(objects.attributeClasses);
    }
    return 0;
}

function popAttributes(ctx: OpenGLContext): number {
    const { attributeStack, objects } = ctx;
    if (ctx.immediateMode) return fail(ctx, GL_INVALID_OPERATION);
    if (attributeStack.depth === 0) return fail(ctx, GL_STACK_UNDERFLOW);
    const record = attributeStack.records[--attributeStack.depth], { mask, units } = record;
    const moved = mask & Group.VIEWPORT && (ctx.viewportX !== record.viewportX || ctx.viewportY !== record.viewportY
        || ctx.viewportW !== record.viewportW || ctx.viewportH !== record.viewportH);
    copyGroups(ctx, record, mask, units);
    if (moved) setViewport(ctx, ctx.viewportX, ctx.viewportY, ctx.viewportW, ctx.viewportH);
    if (mask & (Group.COLOR_BUFFER | Group.PIXEL_MODE)) restoreBuffers(ctx);
    restoreSwitches(ctx, record, mask);
    if (mask & Group.TEXTURE) restoreTextures(ctx, record);
    if (mask & Group.CURRENT) {
        objects.attributeBits.set(record.attributeBits);
        objects.attributeClasses.set(record.attributeClasses);
    }
    // The material follows the current colour from here on, whichever of the two came back.
    if (mask & (Group.CURRENT | Group.LIGHTING | Group.ENABLE)) applyColorMaterial(ctx);
    return 0;
}

// ---- Client attributes

const PIXEL_STORE = 1;
const VERTEX_ARRAYS = 2;

/** Fields of the context that a client record has as well. */
export const PIXEL_STORE_NAMES = [
    "unpackSwapBytes", "unpackLsbFirst", "unpackAlignment", "unpackRowLength", "unpackSkipPixels", "unpackSkipRows", "unpackImageHeight", "unpackSkipImages",
    "packSwapBytes", "packLsbFirst", "packAlignment", "packRowLength", "packSkipPixels", "packSkipRows", "packImageHeight", "packSkipImages",
] as const satisfies readonly (keyof OpenGLContext)[];
type PixelStoreState = Pick<OpenGLContext, (typeof PIXEL_STORE_NAMES)[number]>;

export interface GLClientAttributeRecord extends PixelStoreState {
    mask: number;
    packBuffer: GLBuffer | null;
    unpackBuffer: GLBuffer | null;
    /** Name of the vertex array object in use, and what it had. */
    vertexArray: number;
    readonly arrays: GLVertexArray;
    arrayBuffer: GLBuffer | null;
    clientActiveTextureUnit: number;
}

export interface GLClientAttributeStack {
    depth: number;
    readonly records: GLClientAttributeRecord[];
}

function createClientRecord(ctx: OpenGLContext): GLClientAttributeRecord {
    return {
        ...Object.fromEntries(PIXEL_STORE_NAMES.map(name => [name, ctx[name]])) as unknown as PixelStoreState,
        mask: 0, packBuffer: null, unpackBuffer: null, vertexArray: 0, arrays: createVertexArray(0), arrayBuffer: null, clientActiveTextureUnit: 0,
    };
}

function copyPixelStore(to: PixelStoreState, from: PixelStoreState): void {
    to.unpackSwapBytes = from.unpackSwapBytes;
    to.unpackLsbFirst = from.unpackLsbFirst;
    to.unpackAlignment = from.unpackAlignment;
    to.unpackRowLength = from.unpackRowLength;
    to.unpackSkipPixels = from.unpackSkipPixels;
    to.unpackSkipRows = from.unpackSkipRows;
    to.unpackImageHeight = from.unpackImageHeight;
    to.unpackSkipImages = from.unpackSkipImages;
    to.packSwapBytes = from.packSwapBytes;
    to.packLsbFirst = from.packLsbFirst;
    to.packAlignment = from.packAlignment;
    to.packRowLength = from.packRowLength;
    to.packSkipPixels = from.packSkipPixels;
    to.packSkipRows = from.packSkipRows;
    to.packImageHeight = from.packImageHeight;
    to.packSkipImages = from.packSkipImages;
}

function copyArray(to: GLArrayPointer, from: GLArrayPointer): void {
    to.size = from.size;
    to.type = from.type;
    to.stride = from.stride;
    to.pointer = from.pointer;
    to.buffer = from.buffer;
    to.enabled = from.enabled;
}

function copyVertexArray(to: GLVertexArray, from: GLVertexArray): void {
    to.elementBuffer = from.elementBuffer;
    to.enabled = from.enabled;
    to.normalized = from.normalized;
    to.integer = from.integer;
    to.bgra = from.bgra;
    copyIntegers(to.size, from.size);
    copyIntegers(to.type, from.type);
    copyIntegers(to.stride, from.stride);
    to.pointer.set(from.pointer);
    for (let i = 0; i < from.buffers.length; i++) to.buffers[i] = from.buffers[i];
    const target = to.fixed, source = from.fixed;
    copyArray(target.vertex, source.vertex);
    copyArray(target.normal, source.normal);
    copyArray(target.color, source.color);
    copyArray(target.secondaryColor, source.secondaryColor);
    copyArray(target.fogCoord, source.fogCoord);
    copyArray(target.index, source.index);
    copyArray(target.edgeFlag, source.edgeFlag);
    for (let i = 0; i < source.texCoords.length; i++) copyArray(target.texCoords[i], source.texCoords[i]);
}

function pushClientAttributes(ctx: OpenGLContext, mask: number): number {
    const { boundBuffers, clientAttributes, vertexArray } = ctx.objects, { depth, records } = clientAttributes;
    if (ctx.immediateMode) return fail(ctx, GL_INVALID_OPERATION);
    if (depth === MAX_ATTRIBUTE_STACK_DEPTH) return fail(ctx, GL_STACK_OVERFLOW);
    const record = records[depth] ??= createClientRecord(ctx);
    record.mask = mask;
    if (mask & PIXEL_STORE) {
        copyPixelStore(record, ctx);
        record.packBuffer = boundBuffers[PIXEL_PACK_BUFFER_SLOT];
        record.unpackBuffer = boundBuffers[PIXEL_UNPACK_BUFFER_SLOT];
    }
    if (mask & VERTEX_ARRAYS) {
        copyVertexArray(record.arrays, vertexArray);
        record.vertexArray = vertexArray.name;
        record.arrayBuffer = boundBuffers[ARRAY_BUFFER_SLOT];
        record.clientActiveTextureUnit = ctx.clientActiveTextureUnit;
    }
    clientAttributes.depth++;
    return 0;
}

const isDeleted = (buffer: GLBuffer | null): boolean => buffer !== null && buffer.deleted;

function holdsDeleted({ elementBuffer, buffers, fixed }: GLVertexArray): boolean {
    for (let i = 0; i < buffers.length; i++) if (isDeleted(buffers[i])) return true;
    for (let i = 0; i < fixed.texCoords.length; i++) if (isDeleted(fixed.texCoords[i].buffer)) return true;
    return isDeleted(elementBuffer) || isDeleted(fixed.vertex.buffer) || isDeleted(fixed.normal.buffer) || isDeleted(fixed.color.buffer)
        || isDeleted(fixed.secondaryColor.buffer) || isDeleted(fixed.fogCoord.buffer) || isDeleted(fixed.index.buffer) || isDeleted(fixed.edgeFlag.buffer);
}

/** A binding does not bring a buffer back that was deleted meanwhile. */
const stillThere = (buffer: GLBuffer | null): GLBuffer | null => isDeleted(buffer) ? null : buffer;

function popClientAttributes(ctx: OpenGLContext): number {
    const { boundBuffers, clientAttributes, vertexArrays, defaultVertexArray } = ctx.objects;
    if (ctx.immediateMode) return fail(ctx, GL_INVALID_OPERATION);
    if (clientAttributes.depth === 0) return fail(ctx, GL_STACK_UNDERFLOW);
    const record = clientAttributes.records[--clientAttributes.depth];
    if (record.mask & PIXEL_STORE) {
        copyPixelStore(ctx, record);
        boundBuffers[PIXEL_PACK_BUFFER_SLOT] = stillThere(record.packBuffer);
        boundBuffers[PIXEL_UNPACK_BUFFER_SLOT] = stillThere(record.unpackBuffer);
    }
    if (record.mask & VERTEX_ARRAYS) {
        ctx.clientActiveTextureUnit = record.clientActiveTextureUnit;
        boundBuffers[ARRAY_BUFFER_SLOT] = stillThere(record.arrayBuffer);
        const vertexArray = record.vertexArray ? vertexArrays.get(record.vertexArray) : defaultVertexArray;
        const letGo = holdsDeleted(record.arrays) || (vertexArray && holdsDeleted(vertexArray)) ? [record.arrays, vertexArray].flatMap(array => array ? heldBuffers(array) : []) : null;
        if (vertexArray) {
            copyVertexArray(vertexArray, record.arrays);
            useVertexArray(ctx, vertexArray);
        }
        letGo?.forEach(buffer => freeIfUnused(ctx, buffer));
    }
    return 0;
}

export function createAttributeStackExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    return {
        glPushAttrib: (_c, _m, args) => pushAttributes(ctx, args[0]),
        glPopAttrib: () => popAttributes(ctx),
        glPushClientAttrib: (_c, _m, args) => pushClientAttributes(ctx, args[0]),
        glPopClientAttrib: () => popClientAttributes(ctx),
    };
}
