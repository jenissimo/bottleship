import { Mem } from "../../core/memory/mem-accessor";
import { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import type { Legacy3DDrawCommand } from "../../backends/webgpu/legacy3d/types";
import { GlideContext } from "./context";
import { bindTexture } from "./texture";
import {
    comparesToBias,
    GR_CMP_ALWAYS,
    GR_ORIGIN_LOWER_LEFT,
    GR_VERTEX_SIZE,
    GR_STWHINT_W_DIFF_TMU0,
    GR_VERTEX_X_OFFSET,
    isWBuffer,
} from "./constants";
import {
    blendIsOpaque,
    combineReferencesTexture,
    packBlend,
    packCombine,
} from "../../backends/webgpu/glide/glide-combine";


type DecodedVertex = {
    x: number;
    y: number;
    ooz: number;
    oow: number;
    tmu0oow: number;
    r: number;
    g: number;
    b: number;
    a: number;
    sow: number;
    tow: number;
};

const floatBitsBuffer = new ArrayBuffer(4);
const floatBitsView = new DataView(floatBitsBuffer);
// Reinterpret a 32-bit register value as the IEEE-754 float the guest passed.
// Glide passes float args (e.g. grSplash x/y/w/h) by value on the stack; reading
// them as `| 0` integers yields garbage.
function dwordToFloat(value: number): number {
    floatBitsView.setUint32(0, value >>> 0, true);
    return floatBitsView.getFloat32(0, true);
}

/**
 * A vertex position reaches the board as fixed point of 12 bits before the point and 4 behind it, so only
 * its value modulo 4096 counts. Titles use that to snap vertices: they add 3 << 18 to every coordinate, which
 * leaves a float no more than 4 bits behind the point.
 */
function screenCoordinate(v: number): number {
    return v >= -2048 && v < 2048 ? v : v - 4096 * Math.floor((v + 2048) / 4096);
}

function normalizeColorComponent(v: number): number {
    return Number.isFinite(v) ? Math.max(0, Math.min(255, v | 0)) : 255;
}

function packRgba(r: number, g: number, b: number, a: number): number {
    const rr = normalizeColorComponent(r);
    const gg = normalizeColorComponent(g);
    const bb = normalizeColorComponent(b);
    const aa = normalizeColorComponent(a);
    return ((aa << 24) | (bb << 16) | (gg << 8) | rr) >>> 0;
}

// The combine equation runs in WGSL (glide-shader-generator.ts); here we only
// decide whether a texture must be bound for this draw. If neither the color nor
// alpha combine references the texture, we skip binding it (the shader's texColor
// defaults to white and is ignored by the combine).
function drawUsesTexture(context: GlideContext): boolean {
    if (!combineReferencesTexture(context.runtime.colorCombine, context.runtime.alphaCombine)) return false;
    if (context.textureChanged || context.textureFrame !== context.frameSnapshot.frameId) bindTexture(context);
    return context.ffpState.textureEnabled;
}

// One bulk read of x..oow plus tmuvtx[0] — 12 consecutive floats from GR_VERTEX_X_OFFSET,
// i.e. through tmuvtx[0].oow at 0x2c, the last field a draw reads. Reading them field by
// field costs a DataView per field, which at three vertices per triangle is the whole
// per-triangle budget. Do NOT round this up: readFloat32Into validates the WHOLE extent
// and refuses the read if any of it is unmapped, so an over-read turns the last vertex of
// an array that ends at the requirement boundary into a white degenerate triangle.
export const GR_VERTEX_FLOATS = 12;
const vertexFloats = new Float32Array(GR_VERTEX_FLOATS);
const F_X = 0, F_Y = 1, F_Z = 2, F_R = 3, F_G = 4, F_B = 5, F_OOZ = 6, F_A = 7, F_OOW = 8;
const F_SOW = 9, F_TOW = 10, F_TMU0_OOW = 11;

function fillVertexFloats(ptr: number, out: Float32Array): void {
    // glide2x has exactly ONE GrVertex layout (glide.h: the GLIDE3 one is behind
    // #ifdef GLIDE3). Scoring the fields to pick a layout per vertex is not a
    // fallback, it is a coin flip that lands differently inside one frame — the
    // symptom is a handful of triangles a frame with garbage s/t and depth.
    if (!Mem.readFloat32Into(ptr, GR_VERTEX_FLOATS, out)) {
        out.fill(0);
        out[F_OOW] = 1;
        out[F_R] = out[F_G] = out[F_B] = out[F_A] = 255;
    }
}

/**
 * The last N grDrawTriangle vertex POINTERS, for `glideTriPtrs`.
 *
 * A frame capture shows the vertex we PUSHED; it cannot say whether a colour came
 * from the guest or from our decode of it. Re-reading the source struct answers
 * that — and, read a frame later, also says whether the guest rewrites the same
 * scratch vertex between triangles. Off until the flag is set: this runs in the
 * hottest handler in the module (22M calls a session in Carmageddon 2).
 */
const TRI_RING = 256;
const triRing = new Uint32Array(TRI_RING * 3);
let triRingCount = 0;

function recordTriangleSource(a: number, b: number, c: number): void {
    if (!(globalThis as { __glideTriPtrRing?: boolean }).__glideTriPtrRing) return;
    const i = (triRingCount++ % TRI_RING) * 3;
    triRing[i] = a; triRing[i + 1] = b; triRing[i + 2] = c;
}

/** [{k, ptrs:[a,b,c]}] newest last, at most TRI_RING entries. */
export function glideTriangleSourceRing(): Array<{ k: number; ptrs: number[] }> {
    const n = Math.min(triRingCount, TRI_RING);
    const out: Array<{ k: number; ptrs: number[] }> = [];
    for (let j = 0; j < n; j++) {
        const idx = ((triRingCount - n + j) % TRI_RING) * 3;
        out.push({ k: triRingCount - n + j, ptrs: [triRing[idx]!, triRing[idx + 1]!, triRing[idx + 2]!] });
    }
    return out;
}

/**
 * grDrawPolygon/…VertexList take a CONTIGUOUS GrVertex[] (glide.h), never a table
 * of pointers. The only compile-time variable is GLIDE_NUM_TMU, which the SDK
 * defaults to 2 (glidesys.h) — that is the stride, not something to guess per call.
 */
function vertexPtrAt(basePtr: number, index: number): number {
    return (basePtr + index * GR_VERTEX_SIZE) >>> 0;
}

/**
 * The whole of a Glide vertex push, over the 12 floats a draw actually reads. Shared
 * verbatim by the OUT-trap path (which reads them out of guest memory) and the
 * write-buffer path (which reads them out of the ring copy taken at call time) — two
 * copies of this would drift on whichever one someone edited, and only under load.
 */
export function pushVertexFloats(context: GlideContext, f: Float32Array, base: number, wraps = true): number {
    const x = wraps ? screenCoordinate(f[base + F_X]!) : f[base + F_X]!;
    const up = wraps ? screenCoordinate(f[base + F_Y]!) : f[base + F_Y]!;
    const y = context.origin === GR_ORIGIN_LOWER_LEFT ? context.height - up : up;
    const z = isWBuffer(context.runtime.depthMode) ? f[base + F_OOW]! : f[base + F_OOZ]! / 65535;
    // tmuvtx[0].oow is only supplied when the app said so via
    // grHints(GR_HINT_STWHINT, GR_STWHINT_W_DIFF_TMU0); otherwise the field holds
    // whatever the app's vertex struct was last left with, and the vertex's own
    // oow is the perspective divisor.
    const perTmuW = (context.runtime.stwHint & GR_STWHINT_W_DIFF_TMU0) !== 0;
    const qRaw = perTmuW ? f[base + F_TMU0_OOW]! : f[base + F_OOW]!;
    const q = Number.isFinite(qRaw) && Math.abs(qRaw) > 1e-8 ? qRaw : 1.0;
    const u = f[base + F_SOW]!;
    const vTex = f[base + F_TOW]!;
    // In delta0 mode the RGB iterators carry zero slopes and are pinned to the
    // grConstantColorValue4 colour, so the hardware never reads the vertex r/g/b:
    // paramIndex drops STATE_REQUIRES_IT_DRGB (gglide.c:1999) and the data list then
    // omits the R/G/B offsets (gglide.c:2270). Titles rely on that and leave those
    // fields stale in a reused scratch vertex — Carmageddon 2 reuses ONE GrVertex[3]
    // on the stack — so iterating them paints a garbage gradient with a hard seam
    // along every shared edge. Alpha is untouched by delta0 and still comes from the
    // vertex. Otherwise: raw iterated color, the WGSL combine unit picks the inputs.
    const rt = context.runtime;
    const a = f[base + F_A]!;
    const color = rt.colorCombineDelta0
        ? packRgba((rt.delta0Rgb >>> 16) & 0xff, (rt.delta0Rgb >>> 8) & 0xff, rt.delta0Rgb & 0xff, a)
        : packRgba(f[base + F_R]!, f[base + F_G]!, f[base + F_B]!, a);
    return context.stream.pushVertex(x, y, z, u, vTex, q, color);
}

function pushVertexFromPtr(context: GlideContext, ptr: number, wraps = true): number {
    fillVertexFloats(ptr >>> 0, vertexFloats);
    return pushVertexFloats(context, vertexFloats, 0, wraps);
}

/**
 * The command the stream is about to flatten into its Int32Array, and the
 * `lastDraw` snapshot field, as reused flyweights.
 *
 * Both are consumed synchronously — pushDraw copies the command out field by
 * field, and cloneFrameSnapshot spreads lastDraw for anyone who keeps it — so a
 * fresh object per call would be two allocations per TRIANGLE for nothing.
 */
const drawCommand: Legacy3DDrawCommand = {
    firstVertex: 0, vertexCount: 0, topology: "triangle-list", textureHandle: 0,
    useTexture: false, blendEnabled: false, depthTestEnabled: false, depthWriteEnabled: false,
    depthFunction: 0, depthFromW: false, depthBias: 0, alphaTestEnabled: false, alphaRef: 0, cullMode: 0, constantColor: 0,
    clampS: false, clampT: false, filterLinear: false, colorCombine: 0, alphaCombine: 0,
    blend: 0, colorMaskRgb: false, colorMaskAlpha: false, alphaTestFunc: 0, fogMode: 0,
    fogColor: 0, mipMapEnabled: false, clipX0: 0, clipY0: 0, clipX1: 0, clipY1: 0,
};

/** The vertex colour as it is. */
const ITERATED_COLOR = packCombine({ function: 1 /*LOCAL*/, factor: 0, local: 0 /*ITERATED*/, other: 0, invert: 0 });

/** The interned "<topology> vtx=" labels the diagnostics ring appends a count to. */
const DRAW_EVENT_LABEL = {
    "point-list": "point-list vtx=",
    "line-list": "line-list vtx=",
    "triangle-list": "triangle-list vtx=",
} as const;

/** grClipWindow counted from the upper left corner of the screen. */
function setClip(context: GlideContext, draw: Legacy3DDrawCommand): void {
    const { minX, minY, maxX, maxY } = context.runtime.clipWindow;
    const upward = context.origin === GR_ORIGIN_LOWER_LEFT;
    draw.clipX0 = minX | 0;
    draw.clipY0 = (upward ? context.height - maxY : minY) | 0;
    draw.clipX1 = maxX | 0;
    draw.clipY1 = (upward ? context.height - minY : maxY) | 0;
}

function pushDraw(
    context: GlideContext,
    topology: "point-list" | "line-list" | "triangle-list",
    firstVertex: number,
    vertexCount: number,
    forceCullDisable: boolean = false,
): void {
    const rt = context.runtime;
    const tmu0 = context.tmus[0];
    // Glide filter mode: 0 = POINT_SAMPLED, 1 = BILINEAR. Treat BILINEAR as linear.
    // Games that don't call grTexFilterMode get whatever the TMU was last set to
    // (initial state is 0 = POINT, matching vendor gsst.c).
    const filterLinear = ((tmu0?.magFilter | 0) === 1) || ((tmu0?.minFilter | 0) === 1);
    const blend = rt.alphaBlend;
    const blendEnabled = !blendIsOpaque(blend.rgbSf, blend.rgbDf, blend.alphaSf, blend.alphaDf);
    // alphaTestFunction is the GR_CMP_* the game set (default GR_CMP_ALWAYS = no test).
    const alphaTestFunc = rt.alphaTestFunction | 0;
    const draw = drawCommand;
    draw.firstVertex = firstVertex;
    draw.vertexCount = vertexCount;
    draw.topology = topology;
    draw.useTexture = drawUsesTexture(context);
    draw.textureHandle = context.ffpState.textureHandle;
    draw.blendEnabled = blendEnabled;
    draw.depthTestEnabled = context.ffpState.depthTestEnabled;
    draw.depthWriteEnabled = context.ffpState.depthWriteEnabled;
    draw.depthFunction = rt.depthFunction;
    draw.depthFromW = isWBuffer(rt.depthMode);
    draw.depthBias = comparesToBias(rt.depthMode) ? 0 : rt.depthBias;
    draw.alphaTestEnabled = alphaTestFunc !== GR_CMP_ALWAYS;
    draw.alphaRef = rt.alphaReference;
    draw.cullMode = forceCullDisable ? 0 : rt.cullMode;
    // The board takes the sign of the area in its own coordinates; turning y over changed it.
    if (draw.cullMode !== 0 && context.origin === GR_ORIGIN_LOWER_LEFT) draw.cullMode ^= 3;
    draw.constantColor = rt.constantColorValue >>> 0;
    draw.clampS = (tmu0?.clampS | 0) !== 0;
    draw.clampT = (tmu0?.clampT | 0) !== 0;
    draw.filterLinear = filterLinear;
    // Real combine / blend / fog state for the WGSL pipeline.
    draw.colorCombine = packCombine(rt.colorCombine);
    draw.alphaCombine = packCombine(rt.alphaCombine);
    draw.blend = packBlend(blend.rgbSf, blend.rgbDf, blend.alphaSf, blend.alphaDf);
    draw.colorMaskRgb = rt.colorMask.rgb;
    draw.colorMaskAlpha = rt.colorMask.alpha;
    draw.alphaTestFunc = alphaTestFunc;
    draw.fogMode = rt.fogMode | 0;
    draw.fogColor = rt.fogColor >>> 0;
    // GR_MIPMAP_DISABLE (0) means the TMU samples the largest LOD only.
    draw.mipMapEnabled = ((tmu0?.mipMapMode | 0) !== 0);
    setClip(context, draw);

    context.stream.pushDraw(draw);
    context.frameSnapshot.drawCalls++;
    context.frameSnapshot.frameCounters.vertexBytes += vertexCount * 28;
    const last = context.frameSnapshot.lastDraw ??= {
        topology, vertexCount, textured: false, blend: false,
        depthTest: false, alphaTest: false, timestamp: 0,
    };
    last.topology = topology;
    last.vertexCount = vertexCount;
    last.textured = draw.useTexture;
    last.blend = draw.blendEnabled;
    last.depthTest = draw.depthTestEnabled;
    last.alphaTest = draw.alphaTestEnabled;
    last.timestamp = performance.now();
    context.diagnostics.push("draw", DRAW_EVENT_LABEL[topology], vertexCount);
}

/**
 * grBufferClear. It writes only what grColorMask and grDepthMask let through, and only inside grClipWindow.
 * Before the first draw of a frame a clear of the whole screen is the way the GPU begins the frame; any
 * other clear is a rectangle in its place among the draws.
 */
export function clearBuffers(context: GlideContext, color: number, alpha: number, depth: number): void {
    const rt = context.runtime, clip = rt.clipWindow, stream = context.stream;
    if (!rt.colorMask.rgb && !rt.colorMask.alpha && !rt.depthMask) return;
    const argb = ((alpha & 0xff) << 24 | color & 0xffffff) >>> 0;
    const whole = clip.minX <= 0 && clip.minY <= 0 && clip.maxX >= context.width && clip.maxY >= context.height;
    if (whole && (stream.commandCount === 0 || stream.onlyClears())) {
        if (rt.colorMask.rgb) context.pendingClearColor = argb;
        if (rt.depthMask) context.pendingClearDepth = depth;
        stream.pushClear({ color: argb, depth, clearColor: rt.colorMask.rgb, clearDepth: rt.depthMask });
        return;
    }
    const first = stream.getVertexCount(), z = depth / 65535;
    const rgba = packRgba((argb >>> 16) & 0xff, (argb >>> 8) & 0xff, argb & 0xff, argb >>> 24);
    for (const [x, y] of [[0, 0], [1, 0], [1, 1], [0, 0], [1, 1], [0, 1]] as const) {
        stream.pushVertex(x * context.width, y * context.height, z, 0, 0, 1, rgba);
    }
    const draw = drawCommand;
    draw.firstVertex = first;
    draw.vertexCount = 6;
    draw.topology = "triangle-list";
    draw.useTexture = draw.blendEnabled = draw.alphaTestEnabled = draw.depthFromW = false;
    draw.depthTestEnabled = draw.depthWriteEnabled = rt.depthMask;
    draw.depthFunction = draw.alphaTestFunc = GR_CMP_ALWAYS;
    draw.depthBias = draw.cullMode = draw.fogMode = 0;
    draw.colorCombine = draw.alphaCombine = ITERATED_COLOR;
    draw.colorMaskRgb = rt.colorMask.rgb;
    draw.colorMaskAlpha = rt.colorMask.alpha;
    setClip(context, draw);
    stream.pushDraw(draw);
}

function drawIndexedPolygon(context: GlideContext, nVerts: number, indexListPtr: number, vertexListPtr: number): void {
    if (nVerts < 3 || !vertexListPtr) return;
    const indexList: number[] = [];
    for (let i = 0; i < nVerts; i++) {
        if (indexListPtr) {
            indexList.push(Mem.readInt32(indexListPtr + i * 4) ?? i);
        } else {
            indexList.push(i);
        }
    }

    const first = context.stream.getVertexCount();
    for (let i = 1; i < nVerts - 1; i++) {
        const i0 = indexList[0] ?? 0;
        const i1 = indexList[i] ?? i;
        const i2 = indexList[i + 1] ?? (i + 1);
        pushVertexFromPtr(context, vertexPtrAt(vertexListPtr, i0));
        pushVertexFromPtr(context, vertexPtrAt(vertexListPtr, i1));
        pushVertexFromPtr(context, vertexPtrAt(vertexListPtr, i2));
    }

    const vertexCount = (nVerts - 2) * 3;
    if (vertexCount > 0) {
        pushDraw(context, "triangle-list", first, vertexCount);
    }
}

function drawSimpleRect(context: GlideContext, x: number, y: number, w: number, h: number): void {
    const first = context.stream.getVertexCount();
    // grSplash draws with the constant color as the iterated color.
    const color = context.runtime.constantColorValue >>> 0;
    context.stream.pushVertex(x, y, 0, 0, 0, 1, color);
    context.stream.pushVertex(x + w, y, 0, 255, 0, 1, color);
    context.stream.pushVertex(x + w, y + h, 0, 255, 255, 1, color);
    context.stream.pushVertex(x, y, 0, 0, 0, 1, color);
    context.stream.pushVertex(x + w, y + h, 0, 255, 255, 1, color);
    context.stream.pushVertex(x, y + h, 0, 0, 255, 1, color);
    pushDraw(context, "triangle-list", first, 6);
}

/**
 * The whole of grDrawTriangle, shared by the OUT-trap path and the write-buffer drain.
 *
 * `captured`, when present, is the three vertices the WBUF trampoline copied into the ring
 * at CALL time, laid out as GR_VERTEX_FLOATS floats each — which is the entire reason a
 * call taking guest pointers can be deferred at all. The pointers are still passed so the
 * diagnostic ring records what the guest actually handed us, not where we read it from.
 */
export function applyGrDrawTriangle(
    context: GlideContext,
    a: number,
    b: number,
    c: number,
    captured: Float32Array | null,
): number {
    if (!a || !b || !c) return 0;
    const first = context.stream.getVertexCount();
    if (captured) {
        pushVertexFloats(context, captured, 0);
        pushVertexFloats(context, captured, GR_VERTEX_FLOATS);
        pushVertexFloats(context, captured, GR_VERTEX_FLOATS * 2);
    } else {
        pushVertexFromPtr(context, a);
        pushVertexFromPtr(context, b);
        pushVertexFromPtr(context, c);
    }
    pushDraw(context, "triangle-list", first, 3);
    recordTriangleSource(a, b, c);
    return 0;
}

export function createDrawExports(context: GlideContext): Record<string, ThunkImplementation> {
    return {
        "_grDrawPoint@4": (_ctx, _mem, args) => {
            const ptr = args[0] >>> 0;
            if (!ptr) return 0;
            const first = context.stream.getVertexCount();
            pushVertexFromPtr(context, ptr);
            pushDraw(context, "point-list", first, 1);
            return 0;
        },

        "_grDrawLine@8": (_ctx, _mem, args) => {
            const a = args[0] >>> 0;
            const b = args[1] >>> 0;
            if (!a || !b) return 0;
            const first = context.stream.getVertexCount();
            pushVertexFromPtr(context, a);
            pushVertexFromPtr(context, b);
            pushDraw(context, "line-list", first, 2);
            return 0;
        },

        "_grDrawTriangle@12": (_ctx, _mem, args) =>
            applyGrDrawTriangle(context, args[0] >>> 0, args[1] >>> 0, args[2] >>> 0, null),

        // It clips to grClipWindow before the board sees a coordinate, so none of them wraps around.
        // Here every draw has that window as its scissor.
        "_guDrawTriangleWithClip@12": (_ctx, _mem, args) => {
            if (!args[0] || !args[1] || !args[2]) return 0;
            const first = context.stream.getVertexCount();
            for (let i = 0; i < 3; i++) pushVertexFromPtr(context, args[i]!, false);
            pushDraw(context, "triangle-list", first, 3);
            return 0;
        },

        "_grDrawPlanarPolygon@12": (_ctx, _mem, args) => {
            drawIndexedPolygon(context, args[0] | 0, args[1] >>> 0, args[2] >>> 0);
            return 0;
        },

        "_grDrawPlanarPolygonVertexList@8": (_ctx, _mem, args) => {
            drawIndexedPolygon(context, args[0] | 0, 0, args[1] >>> 0);
            return 0;
        },

        "_grDrawPolygon@12": (_ctx, _mem, args) => {
            drawIndexedPolygon(context, args[0] | 0, args[1] >>> 0, args[2] >>> 0);
            return 0;
        },

        "_grDrawPolygonVertexList@8": (_ctx, _mem, args) => {
            drawIndexedPolygon(context, args[0] | 0, 0, args[1] >>> 0);
            return 0;
        },

        "_grSplash@20": (_ctx, _mem, args) => {
            // grSplash(float x, float y, float width, float height, FxU32 frameNumber)
            const x = dwordToFloat(args[0] >>> 0);
            const y = dwordToFloat(args[1] >>> 0);
            const w = dwordToFloat(args[2] >>> 0);
            const h = dwordToFloat(args[3] >>> 0);
            drawSimpleRect(context, x, y, w, h);
            return 0;
        },

        "_grAADrawLine@8": (_ctx, _mem, args) => {
            const a = args[0] >>> 0;
            const b = args[1] >>> 0;
            if (!a || !b) return 0;
            const first = context.stream.getVertexCount();
            pushVertexFromPtr(context, a);
            pushVertexFromPtr(context, b);
            pushDraw(context, "line-list", first, 2, /*forceCullDisable*/ true);
            return 0;
        },

        "_grAADrawPoint@4": (_ctx, _mem, args) => {
            const ptr = args[0] >>> 0;
            if (!ptr) return 0;
            const first = context.stream.getVertexCount();
            pushVertexFromPtr(context, ptr);
            pushDraw(context, "point-list", first, 1, /*forceCullDisable*/ true);
            return 0;
        },

        "_grAADrawPolygon@12": (_ctx, _mem, args) => {
            drawIndexedPolygon(context, args[0] | 0, args[1] >>> 0, args[2] >>> 0);
            return 0;
        },

        "_grAADrawPolygonVertexList@8": (_ctx, _mem, args) => {
            drawIndexedPolygon(context, args[0] | 0, 0, args[1] >>> 0);
            return 0;
        },

        // grAADrawTriangle(a, b, c, ab_antialias, bc_antialias, ca_antialias) = @24.
        // We don't emulate edge antialiasing flags (args[3..5]); draw as a normal tri.
        "_grAADrawTriangle@24": (_ctx, _mem, args) => {
            const a = args[0] >>> 0;
            const b = args[1] >>> 0;
            const c = args[2] >>> 0;
            if (!a || !b || !c) return 0;
            const first = context.stream.getVertexCount();
            pushVertexFromPtr(context, a);
            pushVertexFromPtr(context, b);
            pushVertexFromPtr(context, c);
            pushDraw(context, "triangle-list", first, 3, /*forceCullDisable*/ true);
            return 0;
        },
    };
}

