import type { CaptureContext, FieldPolicy, RestoreContext } from "../../savestate/participant";
import { stateKeys } from "../../savestate/participant";
import { CaptureRefusal } from "../../savestate/object-codecs";
import type { SaveValue } from "../../savestate/value-codec";
import { System } from "../../core/system";
import { gammaService } from "../../core/gamma-service";
import { pushF64 } from "./by-value";
import { createOpenGLExecutor } from "./remote-executor";
import {
    CMD_F32, CMD_I32, DEFAULT_TEXTURE_STORAGE_ID, LEGACY_CMD_F32, LEGACY_CMD_I32, TEXTURE_UNITS, VERT_FLOATS, createMatrixStack, createTexCoord, createTextureGeneration,
    createOpenGLContext, createTextureUnit, GLDrawCommandType, resetOpenGLContext,
    type GLDisplayList, type GLLightState, type GLListCommand, type GLMatrixStack,
    type GLTexGenState, type GLTextureGeneration, type GLTextureUnit, type OpenGLContext,
} from "./context";
import { EVERY_OUTPUT, ofEveryOutput, WINDOW_TARGET } from "./draw-target";
import { DEPTH_LAYOUT, type TexelLayout } from "./texel-layout";
import { createTexture, isRendererOnly, nextTextureVersion, TextureTarget, textureTargetOf, type GLTextureImage, type GLTextureObject, type GLTextureParameters } from "./texture-object";
import type { GLCvaAttrib, GLCvaState } from "./client-arrays";
import { floatsPerVertex, resumePrimitive } from "./immediate";
import { prebakeDisplayList } from "./lists";
import { captureImmediateMaterials, restoreImmediateMaterials, resetImmediateMaterials, type ImmediateMaterialSnapshot } from "./lighting";
import { resetWglState, type WGLContextBinding, type WglContextEntry, type WglState } from "./wgl";
import { captureGluState, restoreGluState, type GluState } from "../glu32";
import { GLU_FLAT, GLU_INSIDE, GLU_LINE, GLU_POINT, GLU_SILHOUETTE, NEW_QUADRIC, type GluQuadric } from "./glu-quadrics";
import { plainContextOffer } from "./capabilities";
import { GL_BACK, GL_BLEND, GL_FRAGMENT_DEPTH, GL_FUNC_ADD, GL_TEXTURE_GEN_Q, GL_TEXTURE_GEN_R, GL_TEXTURE_GEN_S, GL_TEXTURE_GEN_T, MAX_TEXTURE_COORDS } from "./constants";
import { PROGRAM_MATRICES } from "./assembly-programs";
import { ATTRIBUTE_NAMES, PIXEL_STORE_NAMES, type GLAttributeRecord, type GLAttributeStack, type GLClientAttributeRecord } from "./attribute-stack";
import { createGLObjects, drawBuffersOf, type GLObjects } from "./objects";
import {
    GL_ARRAY_POINTER_FIELDS, GL_ASSEMBLY_FIELDS, GL_ASSEMBLY_PROGRAM_FIELDS, GL_ASSEMBLY_TARGET_FIELDS, GL_ATTACHMENT_FIELDS, GL_BUFFER_FIELDS, GL_EXECUTABLE_FIELDS, GL_FRAMEBUFFER_FIELDS, GL_OBJECTS_FIELDS, GL_PROGRAM_FIELDS, GL_QUERY_FIELDS, GL_SHADER_FIELDS,
    GL_VERTEX_ARRAY_FIELDS, objectsOfOldState, restoreObjects, saveObjects, withAssembly, withClientAttributes, withDrawBuffers, withEveryFixedArray, withFramebuffers, withQueries,
} from "./savestate-objects";

export const OPENGL_CONTEXT_FIELDS = {
    process: "host",
    backend: "host",
    executor: "host",
    presenter: "host",
    drawableDC: "save",
    offer: "save",
    error: "save",
    matrixMode: "save",
    modelviewStack: "save",
    projectionStack: "save",
    textureStacks: "save",
    programStacks: "save",
    currentStack: "host",
    currentMatrix: "host",
    enableFlags: "save",
    viewportX: "save",
    viewportY: "save",
    viewportW: "save",
    viewportH: "save",
    viewportFromGuest: "save",
    scissorFromGuest: "save",
    depthRangeNear: "save",
    depthRangeFar: "save",
    clearR: "save",
    clearG: "save",
    clearB: "save",
    clearA: "save",
    clearDepth: "save",
    clearStencil: "save",
    depthFunc: "save",
    depthMask: "save",
    blendSrc: "save",
    blendDst: "save",
    blendSrcAlpha: "save",
    blendDstAlpha: "save",
    blendEquationRgb: "save",
    blendEquationAlpha: "save",
    blendColor: "save",
    alphaFunc: "save",
    alphaRef: "save",
    cullFace: "save",
    frontFace: "save",
    shadeModel: "save",
    polygonModeFront: "save",
    polygonModeBack: "save",
    fogMode: "save",
    fogCoordSource: "save",
    fogDensity: "save",
    fogStart: "save",
    fogEnd: "save",
    fogColor: "save",
    lights: "save",
    materialFrontAmbient: "save",
    materialFrontDiffuse: "save",
    materialFrontSpecular: "save",
    materialFrontEmission: "save",
    materialFrontShininess: "save",
    materialBackAmbient: "save",
    materialBackDiffuse: "save",
    materialBackSpecular: "save",
    materialBackEmission: "save",
    materialBackShininess: "save",
    materialFrontIndexes: "save",
    materialBackIndexes: "save",
    lightModelAmbient: "save",
    colorMaterialFace: "save",
    colorMaterialParam: "save",
    scissorX: "save",
    scissorY: "save",
    scissorW: "save",
    scissorH: "save",
    unpackSwapBytes: "save",
    unpackLsbFirst: "save",
    unpackAlignment: "save",
    unpackRowLength: "save",
    unpackSkipPixels: "save",
    unpackSkipRows: "save",
    unpackImageHeight: "save",
    unpackSkipImages: "save",
    packSwapBytes: "save",
    packLsbFirst: "save",
    packAlignment: "save",
    packRowLength: "save",
    packSkipPixels: "save",
    packSkipRows: "save",
    packImageHeight: "save",
    packSkipImages: "save",
    colorMasks: "save",
    blendedOutputs: "save",
    activeTextureUnit: "save",
    clientActiveTextureUnit: "save",
    textureUnits: "save",
    textures: "save",
    // Frame buffer objects refer to the textures.
    objects: "save",
    nextTextureId: "save",
    clipPlanes: "save",
    renderMode: "save",
    nameStack: "save",
    nameStackTop: "save",
    selectBufferPtr: "save",
    selectBufferSize: "save",
    selectBufferSet: "save",
    selectWriteOffset: "save",
    selectHits: "save",
    selectOverflow: "save",
    selectHit: "save",
    selectMinZ: "save",
    selectMaxZ: "save",
    feedbackBufferPtr: "save",
    feedbackBufferSize: "save",
    feedbackBufferType: "save",
    proxyTextureWidth: "save",
    proxyTextureHeight: "save",
    proxyTextureDepth: "save",
    proxyTextureInternalFormat: "save",
    immediateMode: "save",
    immediateFlatBuf: "save",
    immediateFlatCount: "save",
    immediatePrimMode: "save",
    immediateProgram: "derive",
    currentColor: "save",
    currentNormal: "save",
    currentTexCoord: "save",
    currentSecondaryColor: "save",
    currentFogCoord: "save",
    currentIndex: "save",
    edgeFlag: "save",
    // Those of the current vertex array object.
    vertexArray: "derive",
    normalArray: "derive",
    colorArray: "derive",
    texCoordArrays: "derive",
    cva: "save",
    displayLists: "save",
    nextListId: "save",
    listBase: "save",
    compilingList: "save",
    compilingListMode: "save",
    compilingCommands: "save",
    listScratch: "save",
    replayingList: "save",
    commands: "save",
    vertArena: "save",
    // Submitted before a state is taken.
    frame: "derive",
    frameSnapshot: "save",
    frameId: "save",
    stringCache: "save",
    hints: "save",
    pointSize: "save",
    lineWidth: "save",
    stencilFunc: "save",
    stencilRef: "save",
    stencilMask: "save",
    stencilFail: "save",
    stencilZFail: "save",
    stencilZPass: "save",
    stencilWriteMask: "save",
    stencilBack: "save",
    rasterPosX: "save",
    rasterPosY: "save",
    rasterPosZ: "save",
    rasterPosW: "save",
    rasterPosValid: "save",
    rasterColor: "save",
    rasterSecondaryColor: "save",
    rasterIndex: "save",
    rasterTexCoord: "save",
    rasterDistance: "save",
    pixelZoomX: "save",
    pixelZoomY: "save",
    logicOp: "save",
    lineStippleFactor: "save",
    lineStipplePattern: "save",
    polygonOffsetFactor: "save",
    polygonOffsetUnits: "save",
    textureGeneration: "save",
    polygonStipple: "save",
    attributeStack: "save",
    clearIndex: "save",
    indexMask: "save",
    clearAccum: "save",
    drawBuffers: "save",
    readBuffer: "save",
    sampleCoverage: "save",
    sampleCoverageInvert: "save",
    pixelTransfer: "save",
    pixelMaps: "save",
    mapGrid: "save",
} as const satisfies Record<keyof OpenGLContext, FieldPolicy>;

export const GL_TEXTURE_FIELDS = {
    id: "save",
    target: "save",
    images: "save",
    wrapS: "save",
    wrapT: "save",
    wrapR: "save",
    minFilter: "save",
    magFilter: "save",
    maxAnisotropy: "save",
    baseLevel: "save",
    maxLevel: "save",
    minLod: "save",
    maxLod: "save",
    lodBias: "save",
    borderColor: "save",
    swizzle: "save",
    priority: "save",
    generateMipmap: "save",
    depthMode: "save",
    compareMode: "save",
    compareFunc: "save",
    version: "derive",
} as const satisfies Record<keyof GLTextureObject, FieldPolicy>;

export const GL_TEXTURE_IMAGE_FIELDS = {
    width: "save",
    height: "save",
    depth: "save",
    internalFormat: "save",
    layout: "save",
    samples: "save",
    data: "save",
    dirty: "derive",
    version: "derive",
} as const satisfies Record<keyof GLTextureImage, FieldPolicy>;

export const GL_TEXTURE_UNIT_FIELDS = {
    enabled: "save",
    bound: "save",
    texEnvMode: "save",
    envColor: "save",
    combineRgb: "save",
    combineAlpha: "save",
    srcRgb: "save",
    srcAlpha: "save",
    opRgb: "save",
    opAlpha: "save",
    rgbScale: "save",
    alphaScale: "save",
    lodBias: "save",
} as const satisfies Record<keyof GLTextureUnit, FieldPolicy>;

export const GL_DISPLAY_LIST_FIELDS = {
    commands: "save",
    // Made from the commands.
    prebaked: "derive",
} as const satisfies Record<keyof GLDisplayList, FieldPolicy>;

export const GL_LIGHT_FIELDS = {
    ambient: "save",
    diffuse: "save",
    specular: "save",
    position: "save",
    spotDirection: "save",
    spotExponent: "save",
    spotCutoff: "save",
    constantAttenuation: "save",
    linearAttenuation: "save",
    quadraticAttenuation: "save",
} as const satisfies Record<keyof GLLightState, FieldPolicy>;

export const GL_MATRIX_STACK_FIELDS = {
    stack: "save",
    top: "save",
    maxDepth: "save",
} as const satisfies Record<keyof GLMatrixStack, FieldPolicy>;

export const GL_TEXGEN_FIELDS = {
    mode: "save",
    objectPlane: "save",
    eyePlane: "save",
} as const satisfies Record<keyof GLTexGenState, FieldPolicy>;

export const GL_TEXTURE_GENERATION_FIELDS = {
    enabled: "save",
    coordinates: "save",
} as const satisfies Record<keyof GLTextureGeneration, FieldPolicy>;

export const GL_CVA_FIELDS = {
    active: "save",
    first: "save",
    count: "save",
    attribs: "save",
    mvp: "derive",
    mvpValid: "derive",
} as const satisfies Record<keyof GLCvaState, FieldPolicy>;

export const GL_CVA_ATTRIB_FIELDS = {
    covered: "save",
    size: "save",
    type: "save",
    stride: "save",
    pointer: "save",
    data: "derive",
    first: "derive",
    end: "derive",
} as const satisfies Record<keyof GLCvaAttrib, FieldPolicy>;

/** Of the records on the stack; those above it are only kept to be used again. */
export const GL_ATTRIBUTE_RECORD_FIELDS = {
    ...Object.fromEntries(ATTRIBUTE_NAMES.map(name => [name, "save"])) as Record<(typeof ATTRIBUTE_NAMES)[number], "save">,
    mask: "save",
    units: "save",
    enabled: "save",
    hintValues: "save",
    attributeBits: "save",
    attributeClasses: "save",
    textureParameters: "save",
} as const satisfies Record<keyof GLAttributeRecord, FieldPolicy>;

export const WGL_STATE_FIELDS = {
    nextHglrc: "save",
    contexts: "save",
    threadBindings: "save",
    currentHglrc: "save",
    currentHdc: "save",
    extensionsString: "save",
    swapIntervals: "save",
} as const satisfies Record<keyof WglState, FieldPolicy>;

export const WGL_CONTEXT_FIELDS = {
    hdc: "save",
    attached: "save",
    offer: "save",
} as const satisfies Record<keyof WglContextEntry, FieldPolicy>;

export const WGL_BINDING_FIELDS = {
    hglrc: "save",
    hdc: "save",
} as const satisfies Record<keyof WGLContextBinding, FieldPolicy>;

export interface OpenGLColorTarget {
    width: number;
    height: number;
    pixels: string;
}

interface OpenGLSavedGammaRamp {
    channels: string;
    isIdentity: boolean;
}

export interface OpenGLSavedState {
    context: Record<string, SaveValue>;
    wgl: Record<string, SaveValue>;
    glu: GluState;
    presenterActive: boolean;
    color: OpenGLColorTarget | null;
    immediateMaterials: ImmediateMaterialSnapshot | null;
    gamma?: OpenGLSavedGammaRamp | null;
}

export const OPENGL32_SCHEMA = {
    context: OPENGL_CONTEXT_FIELDS,
    texture: GL_TEXTURE_FIELDS,
    textureImage: GL_TEXTURE_IMAGE_FIELDS,
    unit: GL_TEXTURE_UNIT_FIELDS,
    displayList: GL_DISPLAY_LIST_FIELDS,
    light: GL_LIGHT_FIELDS,
    matrixStack: GL_MATRIX_STACK_FIELDS,
    objects: GL_OBJECTS_FIELDS,
    framebuffer: GL_FRAMEBUFFER_FIELDS,
    attachment: GL_ATTACHMENT_FIELDS,
    query: GL_QUERY_FIELDS,
    buffer: GL_BUFFER_FIELDS,
    vertexArray: GL_VERTEX_ARRAY_FIELDS,
    arrayPointer: GL_ARRAY_POINTER_FIELDS,
    shader: GL_SHADER_FIELDS,
    program: GL_PROGRAM_FIELDS,
    executable: GL_EXECUTABLE_FIELDS,
    assembly: GL_ASSEMBLY_FIELDS,
    assemblyTarget: GL_ASSEMBLY_TARGET_FIELDS,
    assemblyProgram: GL_ASSEMBLY_PROGRAM_FIELDS,
    texGen: GL_TEXGEN_FIELDS,
    textureGeneration: GL_TEXTURE_GENERATION_FIELDS,
    attributeRecord: GL_ATTRIBUTE_RECORD_FIELDS,
    clientAttributes: stateKeys<Omit<GLClientAttributeRecord, (typeof PIXEL_STORE_NAMES)[number]>>({
        mask: true, packBuffer: true, unpackBuffer: true, vertexArray: true, arrays: true, arrayBuffer: true, clientActiveTextureUnit: true,
    }),
    pixelStore: [...PIXEL_STORE_NAMES],
    cva: GL_CVA_FIELDS,
    cvaAttrib: GL_CVA_ATTRIB_FIELDS,
    wgl: WGL_STATE_FIELDS,
    wglContext: WGL_CONTEXT_FIELDS,
    wglBinding: WGL_BINDING_FIELDS,
    quadric: stateKeys<GluQuadric>({ normals: true, texture: true, orientation: true, drawStyle: true }),
    glu: stateKeys<GluState>({ nextQuadricId: true, quadrics: true }),
    color: stateKeys<OpenGLColorTarget>({ width: true, height: true, pixels: true }),
    immediateMaterials: stateKeys<ImmediateMaterialSnapshot>({ index: true, materials: true }),
    gamma: stateKeys<OpenGLSavedGammaRamp>({ channels: true, isIdentity: true }),
    state: stateKeys<OpenGLSavedState>({ context: true, wgl: true, glu: true, presenterActive: true, color: true, immediateMaterials: true, gamma: true }),
};

/** Version 5 knew one kind of context, and kept guest strings by their GL name. */
export function migrateWithoutOffers(state: SaveValue): SaveValue {
    const saved = state as unknown as OpenGLSavedState;
    const offer = { ...plainContextOffer() } as unknown as SaveValue;
    const contexts = (saved.wgl.contexts as [number, Record<string, SaveValue>][]).map(([hglrc, entry]) => [hglrc, { ...entry, offer }]);
    return migrateWithoutObjects({ ...saved, context: { ...saved.context, offer, stringCache: [] }, wgl: { ...saved.wgl, contexts } } as unknown as SaveValue);
}

/** Version 6 had nothing but the fixed-function arrays. */
export function migrateWithoutObjects(state: SaveValue): SaveValue {
    const saved = state as unknown as OpenGLSavedState;
    return migrateBakedLists({ ...saved, context: { ...saved.context, objects: objectsOfOldState(createGLObjects(), saved.context) } } as unknown as SaveValue);
}

/** Version 7 kept the baked vertices of the lists, and no data of what their commands point at. */
export function migrateBakedLists(state: SaveValue): SaveValue {
    const saved = state as unknown as OpenGLSavedState;
    return migrateSharedSides({ ...saved, context: { ...saved.context, listScratch: { address: 0, size: 0 } } } as unknown as SaveValue);
}

/** Lists used to keep doubles from memory as numbers and doubles passed by value as their dwords. */
function withDoublesAsDwords(commands: SaveValue): SaveValue {
    return (commands as unknown as GLListCommand[]).map(command => {
        const [, indexed, count] = /^gl(MultiTexCoord|VertexAttrib)?[A-Za-z]*([1-4])d$/.exec(command.fn) ?? [];
        const before = indexed ? 1 : 0;
        if (!count || command.args.length !== before + Number(count)) return command;
        const args = command.args.slice(0, before);
        for (const value of command.args.slice(before)) pushF64(args, value);
        return { ...command, args };
    }) as unknown as SaveValue;
}

type Parameters = Record<string, SaveValue>;
const freshParameters = (names: readonly (keyof GLTextureParameters)[]): Parameters => {
    const fresh = createTexture(0, null);
    return Object.fromEntries(names.map(name => [name, fresh[name] as SaveValue]));
};

/** Gives every texture the values of a new one for these parameters. */
function withParameters(state: SaveValue, ...names: (keyof GLTextureParameters)[]): SaveValue {
    const saved = state as unknown as OpenGLSavedState, added = freshParameters(names);
    const textures = (saved.context.textures as [number, Parameters][]).map(([id, texture]) => [id, { ...texture, ...added }]);
    return { ...saved, context: { ...saved.context, textures } } as unknown as SaveValue;
}

/** The same, and for the parameters that glPushAttrib keeps. */
function withKeptParameters(state: SaveValue, ...names: (keyof GLTextureParameters)[]): SaveValue {
    const saved = withParameters(state, ...names) as unknown as OpenGLSavedState, added = freshParameters(names);
    const { records, ...stack } = saved.context.attributeStack as { records: (Parameters & { textureParameters: Parameters[] })[] };
    return {
        ...saved,
        context: {
            ...saved.context,
            attributeStack: { ...stack, records: records.map(record => ({ ...record, textureParameters: record.textureParameters.map(parameters => ({ ...parameters, ...added })) })) },
        },
    } as unknown as SaveValue;
}

/** Version 26 had depth in renderbuffers only. */
export const migrateWithoutDepthTextures = (state: SaveValue): SaveValue => migrateWithoutQueries(withKeptParameters(state, "depthMode", "compareMode", "compareFunc"));

export function migrateWithoutQueries(state: SaveValue): SaveValue {
    const saved = state as unknown as OpenGLSavedState;
    return migrateFlatImages({ ...saved, context: { ...saved.context, objects: withQueries(saved.context.objects) } } as unknown as SaveValue);
}

/** Version 29 had no volumes. */
export function migrateFlatImages(state: SaveValue): SaveValue {
    const saved = state as unknown as OpenGLSavedState, { context } = saved;
    const textures = (context.textures as [number, Record<string, SaveValue>][]).map(([id, texture]) =>
        [id, { ...texture, images: (texture.images as (Record<string, SaveValue> | null)[]).map(image => image && { ...image, depth: 1 }) }]);
    return { ...saved, context: { ...context, textures, proxyTextureDepth: Math.min(1, context.proxyTextureWidth as number) } } as unknown as SaveValue;
}

/** Version 25 had no levels but those that the program brought. */
export const migrateGivenLevels = (state: SaveValue): SaveValue => migrateWithoutDepthTextures(withKeptParameters(state, "generateMipmap"));

/** What versions up to 24 kept of the outputs: one buffer, and switches for all of them. */
function withOutputs({ colorMaskR, colorMaskG, colorMaskB, colorMaskA, drawBuffer, ...state }: Record<string, SaveValue>, blends: boolean): Record<string, SaveValue> {
    const components = [colorMaskR, colorMaskG, colorMaskB, colorMaskA].reduce((bits: number, on, i) => on ? bits | 1 << i : bits, 0);
    return { ...state, colorMasks: ofEveryOutput(components), blendedOutputs: blends ? EVERY_OUTPUT : 0, drawBuffers: drawBuffersOf(drawBuffer as number) };
}

/** Version 24 had one colour output, and blending among the switches of glEnable: the second one in a record of glPushAttrib. */
export function migrateSingleOutput(state: SaveValue): SaveValue {
    const saved = state as unknown as OpenGLSavedState, { context } = saved, flags = context.enableFlags as number[];
    const { records, ...stack } = context.attributeStack as { records: (Record<string, SaveValue> & { enabled: Uint8Array })[] };
    return migrateGivenLevels({
        ...saved,
        context: {
            ...withOutputs(context, flags.includes(GL_BLEND)), enableFlags: flags.filter(name => name !== GL_BLEND), objects: withDrawBuffers(context.objects),
            attributeStack: { ...stack, records: records.map(record => ({ ...withOutputs(record, record.enabled[1] !== 0), enabled: record.enabled.filter((_, i) => i !== 1) })) },
        },
    } as unknown as SaveValue);
}

/** Version 23 had one sample for every pixel. */
export function migrateSingleSamples(state: SaveValue): SaveValue {
    const saved = state as unknown as OpenGLSavedState;
    const textures = (saved.context.textures as [number, Record<string, SaveValue>][]).map(([id, texture]) =>
        [id, { ...texture, images: (texture.images as (Record<string, SaveValue> | null)[]).map(image => image && { ...image, samples: 0 }) }]);
    return migrateSingleOutput({ ...saved, context: { ...saved.context, textures } } as unknown as SaveValue);
}

/** Version 22 drew to the window only. */
export function migrateWithoutFramebuffers(state: SaveValue): SaveValue {
    const saved = state as unknown as OpenGLSavedState, { objects, drawBuffer, readBuffer } = saved.context;
    return migrateSingleSamples({ ...saved, context: { ...saved.context, objects: withFramebuffers(objects, drawBuffer as number, readBuffer as number) } } as unknown as SaveValue);
}

/** Version 21 drew no quadrics, and gave new ones numbers that say something else in GLU: flat normals, and two that do not exist for their state. */
export function migrateUndrawnQuadrics(state: SaveValue): SaveValue {
    const saved = state as unknown as OpenGLSavedState;
    const quadrics = saved.glu.quadrics.map(([id, { normals, texture, orientation, drawStyle }]): [number, GluQuadric] => [id, {
        normals: normals === GLU_FLAT ? NEW_QUADRIC.normals : normals, texture, orientation: orientation === GLU_INSIDE ? orientation : NEW_QUADRIC.orientation,
        drawStyle: [GLU_POINT, GLU_LINE, GLU_SILHOUETTE].includes(drawStyle) ? drawStyle : NEW_QUADRIC.drawStyle,
    }]);
    return migrateWithoutFramebuffers({ ...saved, glu: { ...saved.glu, quadrics } } as unknown as SaveValue);
}

/** Version 19 had no attribute stacks, and none of the state that no draw reads. */
export function migrateWithoutStacks(state: SaveValue): SaveValue {
    const saved = withParameters(state, "priority") as unknown as OpenGLSavedState, fresh = createOpenGLContext(null as never);
    const added = Object.fromEntries(([
        "unpackImageHeight", "unpackSkipImages", "packImageHeight", "packSkipImages", "materialFrontIndexes", "materialBackIndexes", "currentIndex", "edgeFlag",
        "rasterColor", "rasterSecondaryColor", "rasterIndex", "rasterTexCoord", "rasterDistance", "polygonStipple", "attributeStack", "clearIndex", "indexMask", "clearAccum",
        "readBuffer", "sampleCoverage", "sampleCoverageInvert", "pixelTransfer", "pixelMaps", "mapGrid",
    ] as const).map(name => [name, fresh[name]]));
    return migrateUndrawnQuadrics({ ...saved, context: { ...saved.context, ...added, drawBuffer: GL_BACK, objects: withClientAttributes(withEveryFixedArray(saved.context.objects)) } } as unknown as SaveValue);
}

/** Version 18 took the fog from the depth of a fragment only, and no texture unit had a bias. */
export function migrateDepthFog(state: SaveValue): SaveValue {
    const saved = state as unknown as OpenGLSavedState;
    const textureUnits = (saved.context.textureUnits as Record<string, SaveValue>[]).map(unit => ({ ...unit, lodBias: 0 }));
    return migrateWithoutStacks({ ...saved, context: { ...saved.context, fogCoordSource: GL_FRAGMENT_DEPTH, textureUnits } } as unknown as SaveValue);
}

/** Version 17 had no byte and bit order in its pixel store. */
export function migrateOneByteOrder(state: SaveValue): SaveValue {
    const saved = state as unknown as OpenGLSavedState;
    return migrateDepthFog({ ...saved, context: { ...saved.context, unpackSwapBytes: false, unpackLsbFirst: false, packSwapBytes: false, packLsbFirst: false } } as unknown as SaveValue);
}

/** Version 16 sampled every texture without a border and a bias. */
export const migrateBorderless = (state: SaveValue): SaveValue => migrateOneByteOrder(withParameters(state, "wrapR", "lodBias", "borderColor"));

/** Version 15 sampled every texture in the order of its components. */
export const migrateUnswizzled = (state: SaveValue): SaveValue => migrateBorderless(withParameters(state, "swizzle"));

/** Version 14 enabled only 2D textures by unit, and had one texture generation, which the first unit used. */
export function migrateSharedGeneration(state: SaveValue): SaveValue {
    const saved = state as unknown as OpenGLSavedState;
    const { texGenS, texGenT, texGenR, texGenQ, ...context } = saved.context;
    const flags = context.enableFlags as number[];
    const generated = [GL_TEXTURE_GEN_S, GL_TEXTURE_GEN_T, GL_TEXTURE_GEN_R, GL_TEXTURE_GEN_Q].map(name => flags.includes(name));
    const first = { enabled: generated.reduce((bits, on, i) => bits | +on << i, 0), coordinates: [texGenS, texGenT, texGenR, texGenQ] };
    return migrateUnswizzled({
        ...saved,
        context: {
            ...context,
            enableFlags: flags.filter(name => textureTargetOf(name) === null && !(name >= GL_TEXTURE_GEN_S && name <= GL_TEXTURE_GEN_Q)),
            textureUnits: (context.textureUnits as Record<string, SaveValue>[]).map(({ enabled2d, ...unit }) => ({ enabled: enabled2d ? 1 << TextureTarget.D2 : 0, ...unit })),
            textureGeneration: [first, ...Array.from({ length: MAX_TEXTURE_COORDS - 1 }, createTextureGeneration)],
        },
    } as unknown as SaveValue);
}

/** Version 13 knew no assembly programs. */
export function migrateWithoutAssembly(state: SaveValue): SaveValue {
    const saved = state as unknown as OpenGLSavedState;
    const programStacks = Array.from({ length: PROGRAM_MATRICES }, () => createMatrixStack(1));
    return migrateSharedGeneration({ ...saved, context: { ...saved.context, objects: withAssembly(saved.context.objects), programStacks } } as unknown as SaveValue);
}

/** Version 12 had two sets of texture coordinates and one texture matrix, and neither secondary colours nor fog coordinates. */
export function migrateTwoCoordinateSets(state: SaveValue): SaveValue {
    const saved = state as unknown as OpenGLSavedState;
    const { textureStack, ...context } = saved.context;
    const coordinates = context.currentTexCoord as Float32Array[];
    return migrateWithoutAssembly({
        ...saved,
        context: {
            ...context,
            objects: withEveryFixedArray(context.objects),
            textureStacks: [textureStack, ...Array.from({ length: TEXTURE_UNITS - 1 }, () => createMatrixStack(32))],
            currentTexCoord: [...coordinates, ...Array.from({ length: MAX_TEXTURE_COORDS - coordinates.length }, createTexCoord)],
            currentSecondaryColor: new Float32Array([0, 0, 0, 1]), currentFogCoord: 0,
        },
    } as unknown as SaveValue);
}

/** Version 11 had one binding for all targets and drew only from 2D textures, all of them RGBA8. */
export function migrateSingleTarget(state: SaveValue): SaveValue {
    const saved = state as unknown as OpenGLSavedState;
    const units = saved.context.textureUnits as Record<string, SaveValue>[];
    const bound = new Set(units.map(({ boundTexture }) => boundTexture));
    const textures = (saved.context.textures as [number, Record<string, SaveValue>][]).map(([id, texture]) => {
        const images = (texture.images as (Record<string, SaveValue> | null)[]).map(image => image && { ...image, layout: "rgba8unorm" });
        // A name that was never bound can still become a cube.
        return [id, { ...texture, target: images.length || bound.has(id) || id >= DEFAULT_TEXTURE_STORAGE_ID ? TextureTarget.D2 : null, images }];
    });
    const textureUnits = units.map(({ boundTexture = 0, ...unit }) => ({ ...unit, bound: [boundTexture, 0, 0, 0] }));
    return migrateTwoCoordinateSets({ ...saved, context: { ...saved.context, textures, textureUnits } } as unknown as SaveValue);
}

/** Version 10 knew one image per texture and no levels, so what drew then draws with that image alone. */
export function migrateSingleImages(state: SaveValue): SaveValue {
    const saved = state as unknown as OpenGLSavedState;
    const textures = (saved.context.textures as [number, Record<string, SaveValue>][])
        .map(([id, { width, height, internalFormat, data, gpuVersion: _version, ...parameters }]) => [id, {
            ...parameters, images: data === null ? [] : [{ width, height, internalFormat, data }],
            baseLevel: 0, maxLevel: data === null ? 1000 : 0, minLod: -1000, maxLod: 1000,
        }]);
    return migrateSingleTarget({ ...saved, context: { ...saved.context, textures } } as unknown as SaveValue);
}

/** Version 8 had one blending for colour and alpha, one stencil for both faces, two texture units, and
 *  neither fences nor anisotropic textures. */
export function migrateSharedSides(state: SaveValue): SaveValue {
    const saved = state as unknown as OpenGLSavedState;
    const { context } = saved;
    const units = context.textureUnits as SaveValue[];
    const objects = context.objects as Record<string, SaveValue>;
    return migrateSingleImages({
        ...saved,
        context: {
            ...context,
            objects: { ...objects, reserved: [...objects.reserved as SaveValue[], []] },
            displayLists: (context.displayLists as [number, Record<string, SaveValue>][])
                .map(([id, list]) => [id, { ...list, commands: withDoublesAsDwords(list.commands) }]),
            compilingCommands: withDoublesAsDwords(context.compilingCommands),
            textures: (context.textures as [number, Record<string, SaveValue>][]).map(([id, texture]) => [id, { ...texture, maxAnisotropy: 1 }]),
            textureUnits: [...units, ...Array.from({ length: TEXTURE_UNITS - units.length }, createTextureUnit)],
            blendSrcAlpha: context.blendSrc, blendDstAlpha: context.blendDst,
            blendEquationRgb: GL_FUNC_ADD, blendEquationAlpha: GL_FUNC_ADD, blendColor: new Float32Array(4),
            stencilBack: {
                func: context.stencilFunc, ref: context.stencilRef, mask: context.stencilMask, fail: context.stencilFail,
                zFail: context.stencilZFail, zPass: context.stencilZPass, writeMask: context.stencilWriteMask,
            },
        },
    } as unknown as SaveValue);
}

export interface OpenGLRestoreDebt {
    executorOwed: boolean;
    colorSeed: { rgba: Uint8Array; width: number; height: number } | null;
}

export function createRestoreDebt(): OpenGLRestoreDebt {
    return { executorOwed: false, colorSeed: null };
}

type Policy = Readonly<Record<string, FieldPolicy>>;
type Io = Pick<CaptureContext, "blob">;
type Encoder = (value: unknown, where: string, io: Io, owner: unknown) => SaveValue;

/** @transient(read back by prepare() and consumed by the capture that follows it; never survives one capture) */
let colorReadbackError: string | null = null;
/** @transient(read back by prepare() and consumed by the capture that follows it; never survives one capture) */
let colorReadback: { width: number; height: number; rgba: Uint8Array } | null = null;

/** @transient(copies handed to the blob store, so later in-place writes by the guest cannot change saved bytes; each copy is valid for one version of the image) */
const textureCopies = new WeakMap<GLTextureImage, { version: number; source: Uint8Array; bytes: Uint8Array }>();

type TypedCtor =
    | Uint8ArrayConstructor | Uint16ArrayConstructor | Uint32ArrayConstructor
    | Int8ArrayConstructor | Int16ArrayConstructor | Int32ArrayConstructor
    | Float32ArrayConstructor | Float64ArrayConstructor;

const TYPED_CTORS: readonly TypedCtor[] = [
    Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array, Float32Array, Float64Array,
];

function describe(value: unknown): string {
    if (typeof value === "function") return "a function";
    if (value && typeof value === "object") return (value as { constructor?: { name?: string } }).constructor?.name ?? "an object";
    return typeof value;
}

function typedCtorOf(value: object): TypedCtor | null {
    const proto = Object.getPrototypeOf(value);
    return TYPED_CTORS.find(c => c.prototype === proto) ?? null;
}

function encodePlain(value: unknown, where: string): SaveValue {
    if (value === null || typeof value === "boolean" || typeof value === "string" || typeof value === "number") return value;
    if (typeof value !== "object") throw new CaptureRefusal(`opengl32 ${where}: ${describe(value)} has no savestate encoding`);
    if (ArrayBuffer.isView(value)) {
        if (!typedCtorOf(value)) throw new CaptureRefusal(`opengl32 ${where}: ${describe(value)} has no savestate encoding`);
        return (value as Uint8Array).slice();
    }
    if (Array.isArray(value)) {
        if (Object.getPrototypeOf(value) !== Array.prototype) throw new CaptureRefusal(`opengl32 ${where}: ${describe(value)} has no savestate encoding`);
        return value.map((v, i) => encodePlain(v, `${where}[${i}]`));
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
        throw new CaptureRefusal(`opengl32 ${where}: ${describe(value)} has no savestate encoding`);
    }
    const out: Record<string, SaveValue> = {};
    for (const key of Object.keys(value)) {
        const v = (value as Record<string, unknown>)[key];
        if (v === undefined) continue;
        out[key] = encodePlain(v, `${where}.${key}`);
    }
    return out;
}

function decodePlain(saved: SaveValue): SaveValue {
    if (saved === null || typeof saved !== "object") return saved;
    if (ArrayBuffer.isView(saved)) return (saved as Uint8Array).slice();
    if (Array.isArray(saved)) return saved.map(decodePlain);
    const out: Record<string, SaveValue> = {};
    for (const key of Object.keys(saved)) out[key] = decodePlain((saved as Record<string, SaveValue>)[key]!);
    return out;
}

function encodeRecord(
    value: unknown, policy: Policy, where: string, io: Io, special: Readonly<Record<string, Encoder>> = {},
): Record<string, SaveValue> {
    if (value === null || typeof value !== "object") throw new CaptureRefusal(`opengl32 ${where}: ${describe(value)} is not a record`);
    const out: Record<string, SaveValue> = {};
    for (const key of Object.keys(policy)) {
        if (policy[key] !== "save") continue;
        const v = (value as Record<string, unknown>)[key];
        out[key] = special[key] ? special[key](v, `${where}.${key}`, io, value) : encodePlain(v, `${where}.${key}`);
    }
    return out;
}

const record = (policy: Policy, special?: Readonly<Record<string, Encoder>>): Encoder =>
    (value, where, io) => encodeRecord(value, policy, where, io, special);

const listOf = (inner: Encoder): Encoder => (value, where, io, owner) => {
    if (!Array.isArray(value)) throw new CaptureRefusal(`opengl32 ${where}: ${describe(value)} is not a list`);
    return value.map((v, i) => inner(v, `${where}[${i}]`, io, owner));
};

const mapOf = (inner: Encoder): Encoder => (value, where, io, owner) => {
    if (!(value instanceof Map)) throw new CaptureRefusal(`opengl32 ${where}: ${describe(value)} is not a map`);
    return [...value].map(([k, v]) => [encodePlain(k, `${where} key`), inner(v, `${where}[${String(k)}]`, io, owner)]);
};

function bytesOf(view: ArrayBufferView): Uint8Array {
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

function ownedBytes(view: ArrayBufferView): Uint8Array {
    return bytesOf(view).slice();
}

const encodePixels: Encoder = (value, _where, io, owner) => {
    const data = value as Uint8Array | null;
    if (!data || data.length === 0) return null;
    const image = owner as GLTextureImage;
    let copy = textureCopies.get(image);
    if (!copy || copy.version !== image.version || copy.source !== data) {
        copy = { version: image.version, source: data, bytes: data.slice() };
        textureCopies.set(image, copy);
    }
    return io.blob(copy.bytes);
};

const encodeImage = record(GL_TEXTURE_IMAGE_FIELDS, { data: encodePixels });

const CONTEXT_ENCODERS: Readonly<Record<string, Encoder>> = {
    modelviewStack: record(GL_MATRIX_STACK_FIELDS),
    projectionStack: record(GL_MATRIX_STACK_FIELDS),
    textureStacks: listOf(record(GL_MATRIX_STACK_FIELDS)),
    programStacks: listOf(record(GL_MATRIX_STACK_FIELDS)),
    lights: listOf(record(GL_LIGHT_FIELDS)),
    textureUnits: listOf(record(GL_TEXTURE_UNIT_FIELDS)),
    objects: (value, _where, _io, owner) => saveObjects(value as GLObjects, (owner as OpenGLContext).textures),
    textureGeneration: listOf(record(GL_TEXTURE_GENERATION_FIELDS, { coordinates: listOf(record(GL_TEXGEN_FIELDS)) })),
    cva: record(GL_CVA_FIELDS, { attribs: listOf(record(GL_CVA_ATTRIB_FIELDS)) }),
    textures: mapOf(record(GL_TEXTURE_FIELDS, { images: listOf((image, where, io, owner) => image ? encodeImage(image, where, io, owner) : null) })),
    displayLists: mapOf(record(GL_DISPLAY_LIST_FIELDS)),
    attributeStack: (value, where, io) => {
        const { depth, records } = value as GLAttributeStack;
        return { depth, records: listOf(record(GL_ATTRIBUTE_RECORD_FIELDS))(records.slice(0, depth), `${where}.records`, io, value) };
    },
};

function encodeTop(value: unknown, where: string): SaveValue {
    if (value instanceof Map) return [...value].map(([k, v]) => [encodePlain(k, `${where} key`), encodePlain(v, `${where}[${String(k)}]`)]);
    if (value instanceof Set) {
        return [...value].map((v, i) => encodePlain(v, `${where}[${i}]`)).sort((a, b) => (a as number) - (b as number));
    }
    return encodePlain(value, where);
}

function encodeStream(ctx: OpenGLContext, io: Io): SaveValue {
    const count = ctx.commands.count;
    return {
        count,
        i32: count > 0 ? io.blob(ownedBytes(ctx.commands.i32.subarray(0, count * CMD_I32))) : null,
        f32: count > 0 ? io.blob(ownedBytes(ctx.commands.f32.subarray(0, count * CMD_F32))) : null,
    };
}

function encodeArena(ctx: OpenGLContext, io: Io): SaveValue {
    const used = ctx.vertArena.used;
    return { used, data: used > 0 ? io.blob(ownedBytes(ctx.vertArena.data.subarray(0, used))) : null };
}

function encodeImmediate(ctx: OpenGLContext, io: Io): SaveValue {
    if (!ctx.immediateMode && ctx.immediateFlatCount === 0) return null;
    const floats = ctx.immediateFlatCount * floatsPerVertex(ctx);
    return floats > 0 ? io.blob(ownedBytes(ctx.immediateFlatBuf.subarray(0, floats))) : null;
}

export function captureOpenGL(ctx: OpenGLContext, wgl: WglState, io: Io): OpenGLSavedState {
    const context: Record<string, SaveValue> = {};
    for (const key of Object.keys(OPENGL_CONTEXT_FIELDS) as (keyof typeof OPENGL_CONTEXT_FIELDS)[]) {
        if (OPENGL_CONTEXT_FIELDS[key] !== "save") continue;
        const value = (ctx as unknown as Record<string, unknown>)[key];
        const where = `context.${key}`;
        if (key === "commands") context[key] = encodeStream(ctx, io);
        else if (key === "vertArena") context[key] = encodeArena(ctx, io);
        else if (key === "immediateFlatBuf") context[key] = encodeImmediate(ctx, io);
        else if (CONTEXT_ENCODERS[key]) context[key] = CONTEXT_ENCODERS[key]!(value, where, io, ctx);
        else context[key] = encodeTop(value, where);
    }

    const wglSaved: Record<string, SaveValue> = {};
    for (const key of Object.keys(WGL_STATE_FIELDS) as (keyof WglState)[]) {
        wglSaved[key] = key === "contexts" || key === "threadBindings"
            ? mapOf(record(key === "contexts" ? WGL_CONTEXT_FIELDS : WGL_BINDING_FIELDS))(wgl[key], `wgl.${key}`, io, wgl)
            : encodePlain(wgl[key], `wgl.${key}`);
    }

    const presenterActive = !!ctx.presenter && System.getInstance().services.render.getActive() === ctx.presenter;
    const failed = colorReadbackError;
    colorReadbackError = null;
    if (failed !== null) {
        colorReadback = null;
        throw new CaptureRefusal(`opengl32: the colour target could not be read back (${failed})`);
    }
    const readback = colorReadback;
    colorReadback = null;
    const ramp = presenterActive ? gammaService.captureRamp() : null;
    let gamma: OpenGLSavedGammaRamp | null = null;
    if (ramp) {
        const channels = new Float32Array(768);
        channels.set(ramp.red);
        channels.set(ramp.green, 256);
        channels.set(ramp.blue, 512);
        gamma = { channels: io.blob(new Uint8Array(channels.buffer)), isIdentity: ramp.isIdentity };
    }
    return {
        gamma,
        context,
        wgl: wglSaved,
        glu: captureGluState(),
        presenterActive,
        immediateMaterials: captureImmediateMaterials(ctx),
        color: readback ? { width: readback.width, height: readback.height, pixels: io.blob(readback.rgba) } : null,
    };
}

function copyBytes(blob: RestoreContext["blob"], hash: string, expected: number, what: string): Uint8Array {
    const bytes = blob(hash).slice();
    if (bytes.byteLength !== expected) {
        throw new Error(`opengl32: saved ${what} holds ${bytes.byteLength} bytes, expected ${expected}`);
    }
    return bytes;
}

function decodePixels(saved: SaveValue, blob: RestoreContext["blob"]): Uint8Array | null {
    return typeof saved === "string" ? blob(saved).slice() : null;
}

function restoreMap(saved: SaveValue, value: (v: SaveValue) => unknown): Map<unknown, unknown> {
    const out = new Map<unknown, unknown>();
    for (const pair of saved as SaveValue[][]) out.set(pair[0], value(pair[1]!));
    return out;
}

function restoreTexture(saved: SaveValue, blob: RestoreContext["blob"]): GLTextureObject {
    const s = saved as Record<string, SaveValue>;
    const images = (s.images as (Record<string, SaveValue> | null)[]).map((image): GLTextureImage | null => {
        if (!image) return null;
        const data = decodePixels(image.data!, blob);
        return {
            width: image.width as number,
            height: image.height as number,
            depth: image.depth as number,
            internalFormat: image.internalFormat as number,
            layout: image.layout as TexelLayout,
            samples: image.samples as number,
            data,
            dirty: data !== null,
            version: nextTextureVersion(),
        };
    });
    return { ...createTexture(s.id as number, null), ...decodePlain({ ...s, images: null }) as object, images };
}

function restoreDisplayList(saved: SaveValue): GLDisplayList {
    const commands = decodePlain((saved as Record<string, SaveValue>).commands!) as unknown as GLDisplayList["commands"];
    return { commands, prebaked: prebakeDisplayList(commands) };
}

function restoreCva(saved: SaveValue): GLCvaState {
    const s = saved as Record<string, SaveValue>;
    return {
        active: s.active as boolean,
        first: s.first as number,
        count: s.count as number,
        attribs: (s.attribs as Array<Record<string, SaveValue>>).map((a): GLCvaAttrib => ({
            covered: a.covered as boolean,
            size: a.size as number,
            type: a.type as number,
            stride: a.stride as number,
            pointer: a.pointer as number,
            data: new Float32Array(0),
            first: 0,
            end: 0,
        })),
        mvp: new Float32Array(16),
        mvpValid: false,
    };
}

/** The slots of saved command records. Those of an old state are shorter, and get zeros for what they did not have. */
function recordsOf(blob: RestoreContext["blob"], id: string, count: number, slots: number, legacySlots: number): Int32Array {
    const words = new Int32Array(blob(id).slice().buffer);
    if (words.length === count * slots) return words;
    if (words.length !== count * legacySlots) throw new Error("opengl32: invalid command stream length");
    const records = new Int32Array(count * slots);
    for (let i = 0; i < count; i++) records.set(words.subarray(i * legacySlots, (i + 1) * legacySlots), i * slots);
    return records;
}

export function restoreOpenGL(
    ctx: OpenGLContext, wgl: WglState, state: OpenGLSavedState, blob: RestoreContext["blob"], debt: OpenGLRestoreDebt,
): void {
    resetOpenGLContext(ctx);
    resetImmediateMaterials(ctx);
    resetWglState(wgl);
    const target = ctx as unknown as Record<string, unknown>;
    let immediateFloats = 0;
    for (const key of Object.keys(OPENGL_CONTEXT_FIELDS) as (keyof typeof OPENGL_CONTEXT_FIELDS)[]) {
        if (OPENGL_CONTEXT_FIELDS[key] !== "save") continue;
        const saved = state.context[key];
        if (saved === undefined) throw new Error(`opengl32: the saved state has no ${key}`);
        switch (key) {
            case "textures": target[key] = restoreMap(saved, v => restoreTexture(v, blob)); break;
            case "displayLists": target[key] = restoreMap(saved, restoreDisplayList); break;
            case "cva": ctx.cva = restoreCva(saved); break;
            case "objects": restoreObjects(ctx, saved); break;
            case "commands": {
                const s = saved as Record<string, SaveValue>;
                const count = s.count as number;
                if (count > 0) {
                    const i32 = recordsOf(blob, s.i32 as string, count, CMD_I32, LEGACY_CMD_I32), f32 = recordsOf(blob, s.f32 as string, count, CMD_F32, LEGACY_CMD_F32);
                    ctx.commands.restore(count, i32, new Float32Array(f32.buffer));
                    const types = Array.from({ length: count }, (_, c) => ctx.commands.typeAt(c));
                    if (!types.includes(GLDrawCommandType.TARGET)) ctx.commands.target = WINDOW_TARGET;
                }
                break;
            }
            case "vertArena": {
                const s = saved as Record<string, SaveValue>;
                const used = s.used as number;
                if (used > 0) ctx.vertArena.restore(new Float32Array(copyBytes(blob, s.data as string, used * 4, "vertex arena").buffer));
                break;
            }
            case "immediateFlatBuf": {
                if (typeof saved !== "string") break;
                const bytes = blob(saved).slice();
                const floats = new Float32Array(bytes.buffer, 0, bytes.byteLength >> 2);
                if (floats.length > ctx.immediateFlatBuf.length) ctx.immediateFlatBuf = new Float32Array(floats.length * 2);
                ctx.immediateFlatBuf.set(floats);
                immediateFloats = floats.length;
                break;
            }
            default: {
                const fresh = target[key];
                if (fresh instanceof Map) target[key] = restoreMap(saved, v => decodePlain(v));
                else if (fresh instanceof Set) target[key] = new Set(decodePlain(saved) as unknown[]);
                else target[key] = decodePlain(saved);
            }
        }
    }

    const w = wgl as unknown as Record<string, unknown>;
    for (const key of Object.keys(WGL_STATE_FIELDS) as (keyof WglState)[]) {
        const saved = state.wgl[key];
        if (saved === undefined) throw new Error(`opengl32: the saved state has no wgl.${key}`);
        w[key] = key === "contexts" || key === "threadBindings" ? restoreMap(saved, v => decodePlain(v)) : decodePlain(saved);
    }
    restoreGluState(state.glu);
    if (state.immediateMaterials === undefined) throw new Error("opengl32: the saved state has no immediateMaterials");
    restoreImmediateMaterials(ctx, state.immediateMaterials);
    resumePrimitive(ctx, immediateFloats);

    const render = System.getInstance().services.render;
    if (state.presenterActive && state.gamma !== undefined) {
        if (state.gamma === null) {
            gammaService.restoreRamp(null);
        } else {
            const channels = new Float32Array(copyBytes(blob, state.gamma.channels, 768 * 4, "display gamma ramp").buffer);
            gammaService.restoreRamp({
                red: channels.subarray(0, 256), green: channels.subarray(256, 512),
                blue: channels.subarray(512), isIdentity: state.gamma.isIdentity,
            });
        }
    }
    if (state.presenterActive && ctx.presenter) render.setActive(ctx.presenter);
    else if (ctx.presenter && render.getActive() === ctx.presenter) render.setActive(null);

    if (state.color) {
        const rgba = copyBytes(blob, state.color.pixels, state.color.width * state.color.height * 4, "colour target");
        debt.colorSeed = { rgba, width: state.color.width, height: state.color.height };
    } else {
        debt.colorSeed = null;
    }
    debt.executorOwed = wgl.currentHglrc !== 0 || state.presenterActive || debt.colorSeed !== null;
    settleRestoreDebt(ctx, debt);
}

export function settleRestoreDebt(ctx: OpenGLContext, debt: OpenGLRestoreDebt): void {
    if (debt.executorOwed && ctx.backend) {
        if (!ctx.executor) ctx.executor = createOpenGLExecutor(ctx, ctx.backend);
        debt.executorOwed = false;
    }
    if (debt.colorSeed && ctx.executor) {
        ctx.executor.seedColor(debt.colorSeed.rgba, debt.colorSeed.width, debt.colorSeed.height);
        debt.colorSeed = null;
    }
}

export async function prepareOpenGL(ctx: OpenGLContext | null): Promise<void> {
    colorReadback = null;
    colorReadbackError = null;
    const executor = ctx?.executor as ReturnType<typeof createOpenGLExecutor> | null | undefined;
    if (!executor || !ctx) return;
    try {
        if (ctx.commands.textureChanges.list.length || ctx.frame.packet() || ctx.objects.queryAnswers.endedCount) ctx.presenter?.flushForReadback();
        await ctx.objects.queryAnswers.all();
        await Promise.all(ctx.objects.landing.values());
        for (const texture of ctx.textures.values()) {
            for (const [index, image] of texture.images.entries()) {
                // A renderbuffer with depth comes back as a new one, like the depth of the window, and so do samples.
                if (!image || image.data || (isRendererOnly(image) && (texture.id < 0 || image.samples))) continue;
                ctx.presenter?.flushForReadback();
                const data = await executor.readTexture(texture.id, index);
                // No command has used it yet, or the renderer lost it.
                if (!data && isRendererOnly(image)) continue;
                if (data?.length !== image.width * image.height * image.depth * 4) throw new Error("OpenGL texture readback failed");
                image.data = data;
            }
        }
        const [width, height] = executor.getDrawableSize();
        if (width <= 0 || height <= 0) return;
        const rgba = await executor.readPixels(0, 0, width, height);
        if (rgba) colorReadback = { width, height, rgba };
    } catch (e) {
        colorReadbackError = e instanceof Error ? e.message : String(e);
    }
}
