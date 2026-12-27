import { BufferResource, type View } from "./resources";
import { encodeSrgb, link, type Stage, type Transfer } from "./shaders";

type GL = WebGL2RenderingContext;
type BufferRange = { buffer: BufferResource; offset?: number; size?: number };
type Resource = BufferRange | View | WebGLSampler;
type GroupLayout = { entries?: GPUBindGroupLayoutEntry[] };
type Group = {
    layout: GroupLayout;
    entries: { binding: number; resource: Resource }[];
    plan?: ReturnType<typeof bindingPlan>;
};

function bindingPlan(group: Group) {
    const keys = group.layout.entries?.filter(e => e.buffer?.hasDynamicOffset).map(e => e.binding) ?? [];
    keys.sort((a, b) => a - b);
    const decode = group.entries.filter(e => "srgb" in e.resource && e.resource.srgb).map(e => e.binding);
    return {
        bindings: new Map(group.entries.map(e => [e.binding, e.resource])),
        dynamic: new Map(keys.map((key, index) => [key, index])),
        decode,
        decodeKey: decode.join(),
    };
}

type Slot = { buffer: BufferResource; offset: number };
type Pass = {
    colorAttachments: ({ view: View; clearValue?: GPUColor; loadOp: GPULoadOp } | null)[];
    depthStencilAttachment?: GPURenderPassDepthStencilAttachment & { view: View };
};
export type Pipeline = GPURenderPipelineDescriptor & {
    linked?: ReturnType<typeof link>;
    transfers?: Map<string, ReturnType<typeof link>>;
    streams?: ReturnType<typeof vertexStreams>;
    layoutKey?: string;
    configureColor(): void;
    getBindGroupLayout(index: number): GroupLayout;
};

function color(c: GPUColor = [0, 0, 0, 0]): [number, number, number, number] {
    if ("r" in c) return [c.r, c.g, c.b, c.a];
    const [r, g, b, a] = c;
    return [r, g, b, a];
}

export function attach(gl: GL, point: number, view: View) {
    const { texture, mipLevel, layer } = view;
    if (texture.target === gl.TEXTURE_3D || texture.target === gl.TEXTURE_2D_ARRAY) {
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, point, texture.handle, mipLevel, layer);
    } else gl.framebufferTexture2D(gl.FRAMEBUFFER, point, texture.face(layer), texture.handle, mipLevel);
}

function comparison(gl: GL, v: GPUCompareFunction = "always") {
    return {
        never: gl.NEVER,
        less: gl.LESS,
        equal: gl.EQUAL,
        "less-equal": gl.LEQUAL,
        greater: gl.GREATER,
        "not-equal": gl.NOTEQUAL,
        "greater-equal": gl.GEQUAL,
        always: gl.ALWAYS,
    }[v];
}

type ColorState = {
    mask: number;
    blend?: [number, number, number, number, number, number];
};

function colorState(gl: GL, target: GPUColorTargetState | null | undefined): ColorState {
    const mask = target ? target.writeMask ?? 15 : 0;
    const blend = target?.blend;
    if (!blend || !mask) return { mask };
    const op = (v: GPUBlendOperation = "add") =>
        ({
            add: gl.FUNC_ADD,
            subtract: gl.FUNC_SUBTRACT,
            "reverse-subtract": gl.FUNC_REVERSE_SUBTRACT,
            min: gl.MIN,
            max: gl.MAX,
        })[v];
    const factors: Partial<Record<GPUBlendFactor, number>> = {
        zero: gl.ZERO,
        one: gl.ONE,
        src: gl.SRC_COLOR,
        "one-minus-src": gl.ONE_MINUS_SRC_COLOR,
        "src-alpha": gl.SRC_ALPHA,
        "one-minus-src-alpha": gl.ONE_MINUS_SRC_ALPHA,
        dst: gl.DST_COLOR,
        "one-minus-dst": gl.ONE_MINUS_DST_COLOR,
        "dst-alpha": gl.DST_ALPHA,
        "one-minus-dst-alpha": gl.ONE_MINUS_DST_ALPHA,
        "src-alpha-saturated": gl.SRC_ALPHA_SATURATE,
        constant: gl.CONSTANT_COLOR,
        "one-minus-constant": gl.ONE_MINUS_CONSTANT_COLOR,
    };
    const { color: c, alpha: a } = blend;
    return {
        mask,
        blend: [
            op(c.operation), op(a.operation),
            factors[c.srcFactor ?? "one"]!, factors[c.dstFactor ?? "zero"]!,
            factors[a.srcFactor ?? "one"]!, factors[a.dstFactor ?? "zero"]!,
        ],
    };
}

function applyColor(gl: GL, { mask, blend }: ColorState, ext?: OES_draw_buffers_indexed, i = 0) {
    const r = !!(mask & 1), g = !!(mask & 2), b = !!(mask & 4), a = !!(mask & 8);
    if (ext) {
        ext.colorMaskiOES(i, r, g, b, a);
        if (!blend) return ext.disableiOES(gl.BLEND, i);
        ext.enableiOES(gl.BLEND, i);
        ext.blendEquationSeparateiOES(i, blend[0], blend[1]);
        ext.blendFuncSeparateiOES(i, blend[2], blend[3], blend[4], blend[5]);
    } else {
        gl.colorMask(r, g, b, a);
        if (!blend) return gl.disable(gl.BLEND);
        gl.enable(gl.BLEND);
        gl.blendEquationSeparate(blend[0], blend[1]);
        gl.blendFuncSeparate(blend[2], blend[3], blend[4], blend[5]);
    }
}

export function colorSetup(gl: GL, targets: GPUFragmentState["targets"], indexed: OES_draw_buffers_indexed | null) {
    const states = Array.from(targets, t => colorState(gl, t));
    if (states.length < 2) return () => applyColor(gl, states[0] ?? { mask: 0 });
    if (indexed) return () => states.forEach((state, i) => applyColor(gl, state, indexed, i));
    const common = states.find(s => s.mask) ?? states[0];
    const buffers = states.map(({ mask, blend }, i) => {
        if (!mask) return gl.NONE;
        if (mask !== common.mask || !!blend !== !!common.blend || blend?.some((v, j) => v !== common.blend?.[j])) {
            throw new Error("Independent WebGL2 color masks or blending require OES_draw_buffers_indexed");
        }
        return gl.COLOR_ATTACHMENT0 + i;
    });
    return () => {
        gl.drawBuffers(buffers);
        applyColor(gl, common);
    };
}

function configure(gl: GL, p: Pipeline, stencilRef: number) {
    p.configureColor();
    const depth = p.depthStencil;
    gl.depthMask(!!depth?.depthWriteEnabled);
    if (depth) {
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(comparison(gl, depth.depthCompare));
    } else gl.disable(gl.DEPTH_TEST);
    if (depth?.depthBias || depth?.depthBiasSlopeScale) {
        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.polygonOffset(depth.depthBiasSlopeScale ?? 0, depth.depthBias ?? 0);
    } else gl.disable(gl.POLYGON_OFFSET_FILL);
    if (depth?.stencilFront || depth?.stencilBack) {
        const op = (v: GPUStencilOperation = "keep") =>
            ({
                keep: gl.KEEP,
                zero: gl.ZERO,
                replace: gl.REPLACE,
                invert: gl.INVERT,
                "increment-clamp": gl.INCR,
                "decrement-clamp": gl.DECR,
                "increment-wrap": gl.INCR_WRAP,
                "decrement-wrap": gl.DECR_WRAP,
            })[v];
        gl.enable(gl.STENCIL_TEST);
        gl.stencilMask(depth.stencilWriteMask ?? 255);
        for (const face of [gl.FRONT, gl.BACK]) {
            const s = face === gl.FRONT ? depth.stencilFront : depth.stencilBack;
            gl.stencilFuncSeparate(face, comparison(gl, s?.compare), stencilRef, depth.stencilReadMask ?? 255);
            gl.stencilOpSeparate(face, op(s?.failOp), op(s?.depthFailOp), op(s?.passOp));
        }
    } else gl.disable(gl.STENCIL_TEST);
    gl.frontFace(p.primitive?.frontFace === "cw" ? gl.CCW : gl.CW);
    const cull = p.primitive?.cullMode;
    if (cull && cull !== "none") {
        gl.enable(gl.CULL_FACE);
        gl.cullFace(cull === "back" ? gl.BACK : gl.FRONT);
    } else gl.disable(gl.CULL_FACE);
}

function vertexStreams(gl: GL, p: Pipeline) {
    return Array.from(p.vertex.buffers ?? [], (layout, slot) => {
        if (!layout) return null;
        const attributes = Array.from(layout.attributes, (a) => {
            const match = /^(float|[us]int|[us]norm)(8|16|32)(?:x([1-4]))?$/.exec(a.format);
            if (!match) throw new Error("Unknown WebGL2 vertex format " + a.format);
            const [, kind, bits, n] = match;
            const size = Number(n ?? 1);
            const type =
                kind === "float"
                    ? bits === "16"
                        ? gl.HALF_FLOAT
                        : gl.FLOAT
                    : kind[0] === "u"
                      ? bits === "8"
                          ? gl.UNSIGNED_BYTE
                          : bits === "16"
                            ? gl.UNSIGNED_SHORT
                            : gl.UNSIGNED_INT
                      : bits === "8"
                        ? gl.BYTE
                        : bits === "16"
                          ? gl.SHORT
                          : gl.INT;
            return {
                loc: a.shaderLocation,
                offset: a.offset,
                size,
                type,
                integer: kind.endsWith("int"),
                normalized: kind.endsWith("norm"),
            };
        });
        return { slot, attributes, stride: layout.arrayStride, perInstance: layout.stepMode === "instance" };
    });
}

export function recordPass(
    gl: GL,
    compile: Parameters<typeof link>[1],
    desc: Pass,
    commands: (() => void)[],
    target: (view: View) => void,
) {
    let pipeline: Pipeline;
    let applied: Pipeline | undefined;
    let program: ReturnType<typeof link> | undefined;
    const encode = desc.colorAttachments.flatMap((v, i) => (v?.view.srgb ? [i] : []));
    const encodeKey = encode.join();
    let converts = encode.length > 0;
    let appliedStencil = 0;
    type ArrayState = { vao: WebGLVertexArrayObject; inputs: Slot[]; index?: BufferResource };
    const arrays = new Map<string, ArrayState>();
    let current: ArrayState | undefined;
    let index: Slot;
    let index32 = false;
    let stencil = 0;
    const slots: Slot[] = [];
    const groups: ReturnType<typeof bindingPlan>[] = [];
    const dynamicOffsets: number[][] = [];
    const uniforms: (Slot & { size: number })[] = [];
    const textures: View["texture"][] = [];
    const samplers: (WebGLSampler | null)[] = [];
    let activeUnit = -1;
    let fb: WebGLFramebuffer | null;

    commands.push(() => {
        applied = undefined;
        uniforms.length = textures.length = samplers.length = 0;
        activeUnit = -1;
        fb = gl.createFramebuffer();
        current = undefined;
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        gl.disable(gl.SCISSOR_TEST);
        gl.colorMask(true, true, true, true);
        gl.depthMask(true);
        gl.stencilMask(255);
        gl.blendColor(0, 0, 0, 0);
        const depth = desc.depthStencilAttachment;
        const colors = desc.colorAttachments;
        const first = colors.find((v) => !!v)?.view ?? depth?.view;
        if (!first) throw new Error("Empty WebGL2 render pass");
        const w = Math.max(1, first.texture.width >> first.mipLevel);
        const h = Math.max(1, first.texture.height >> first.mipLevel);
        gl.viewport(0, 0, w, h);
        gl.depthRange(0, 1);
        gl.scissor(0, 0, w, h);
        gl.drawBuffers(colors.length ? colors.map((v, i) => (v ? gl.COLOR_ATTACHMENT0 + i : gl.NONE)) : [gl.NONE]);
        colors.forEach((v, i) => {
            if (!v) return;
            attach(gl, gl.COLOR_ATTACHMENT0 + i, v.view);
            target(v.view);
        });
        if (depth) {
            const point = depth.view.texture.format.includes("stencil")
                ? gl.DEPTH_STENCIL_ATTACHMENT
                : gl.DEPTH_ATTACHMENT;
            attach(gl, point, depth.view);
        }
        colors.forEach((v, i) => {
            if (v?.loadOp !== "clear") return;
            const [r, g, b, a] = color(v.clearValue);
            gl.clearBufferfv(gl.COLOR, i, v.view.srgb ? [encodeSrgb(r), encodeSrgb(g), encodeSrgb(b), a] : [r, g, b, a]);
        });
        if (depth?.depthLoadOp === "clear") gl.clearBufferfv(gl.DEPTH, 0, [depth.depthClearValue ?? 1]);
        if (depth?.stencilLoadOp === "clear") gl.clearBufferiv(gl.STENCIL, 0, [depth.stencilClearValue ?? 0]);
    });
    let triangleCount = 0;
    let triangleFirst = 0;
    let nextOffset = 0;
    function flushTriangles() {
        if (!triangleCount) return;
        gl.drawArraysInstanced(gl.TRIANGLES, triangleFirst, triangleCount, 1);
        triangleCount = 0;
    }
    function transferred(p: Pipeline) {
        let key = encodeKey;
        for (let i = 0; i < groups.length; i++) key += `|${groups[i]?.decodeKey ?? ""}`;
        const variants = (p.transfers ??= new Map());
        let linked = variants.get(key);
        if (!linked) {
            const transfer: Transfer = {
                encode,
                decode: groups.flatMap((plan, group) => plan?.decode.map((id): [number, number] => [group, id]) ?? []),
            };
            linked = link(gl, compile, p.vertex as unknown as Stage, p.fragment as unknown as Stage, transfer);
            variants.set(key, linked);
        }
        return linked;
    }
    function draw(count: number, instances = 1, first = 0, base = 0, start = 0, indexed = false) {
        commands.push(() => {
            const p = pipeline;
            const data = converts ? transferred(p) : (p.linked ??= link(gl, compile, p.vertex as unknown as Stage, p.fragment as unknown as Stage));
            const streams = (p.streams ??= vertexStreams(gl, p));
            const stream = !indexed && instances === 1 && count > 0 && count % 3 === 0 &&
                (p.primitive?.topology ?? "triangle-list") === "triangle-list" &&
                !data.readsVertexId && streams.length === 1 ? streams[0] : null;
            const stride = stream && !stream.perInstance ? stream.stride : 0;
            const offset = stride && slots[0] ? slots[0].offset + stride * first : 0;
            if (triangleCount) {
                if (stride && slots[0]?.buffer === current!.inputs[0].buffer && offset === nextOffset) {
                    triangleCount += count;
                    nextOffset += stride * count;
                    return;
                }
                flushTriangles();
            }
            const changed = applied !== p || program !== data;
            if (changed) gl.useProgram(data.program);
            if (changed || stencil !== appliedStencil) {
                configure(gl, p, stencil);
                appliedStencil = stencil;
            }
            for (let i = 0; i < data.blocks.length; i++) {
                const { key: [group, id], size } = data.blocks[i];
                const bound = groups[group];
                const b = bound.bindings.get(id) as BufferRange;
                const dynamic = bound.dynamic.get(id);
                const offset = (b.offset ?? 0) + (dynamic === undefined ? 0 : dynamicOffsets[group][dynamic] ?? 0);
                const last = uniforms[i];
                if (last && last.buffer === b.buffer && last.offset === offset && last.size === size) continue;
                gl.bindBufferRange(gl.UNIFORM_BUFFER, i, b.buffer.ensureBuffer(), offset, size);
                if (last) {
                    last.buffer = b.buffer;
                    last.offset = offset;
                    last.size = size;
                } else uniforms[i] = { buffer: b.buffer, offset, size };
            }
            for (let unit = 0; unit < data.images.length; unit++) {
                const { key: [group, id], sampler, location } = data.images[unit];
                const v = groups[group].bindings.get(id) as View;
                const t = v.texture;
                const max = v.levels ? v.mipLevel + v.levels - 1 : t.mipLevelCount - 1;
                if (textures[unit] !== t || t.baseLevel !== v.mipLevel || t.maxLevel !== max) {
                    if (activeUnit !== unit) {
                        gl.activeTexture(gl.TEXTURE0 + unit);
                        activeUnit = unit;
                    }
                    if (textures[unit] !== t) {
                        gl.bindTexture(t.target, t.handle);
                        textures[unit] = t;
                    }
                    if (t.baseLevel !== v.mipLevel) {
                        gl.texParameteri(t.target, gl.TEXTURE_BASE_LEVEL, v.mipLevel);
                        t.baseLevel = v.mipLevel;
                    }
                    if (t.maxLevel !== max) {
                        gl.texParameteri(t.target, gl.TEXTURE_MAX_LEVEL, max);
                        t.maxLevel = max;
                    }
                }
                const filter = sampler ? groups[sampler[0]].bindings.get(sampler[1]) as WebGLSampler : null;
                if (samplers[unit] !== filter) {
                    gl.bindSampler(unit, filter);
                    samplers[unit] = filter;
                }
                if (!data.unitsAssigned) gl.uniform1i(location, unit);
            }
            data.unitsAssigned = true;
            if (changed) {
                const key = p.layoutKey ??= JSON.stringify(streams);
                let state = arrays.get(key);
                if (!state) {
                    const vao = gl.createVertexArray();
                    if (!vao) throw new Error("WebGL2 vertex array allocation failed");
                    state = { vao, inputs: [] };
                    arrays.set(key, state);
                }
                if (state !== current) {
                    gl.bindVertexArray(state.vao);
                    current = state;
                }
            }
            const inputs = current!.inputs;
            let firstVertex = first;
            for (const stream of streams) {
                if (!stream) continue;
                const { slot, stride, perInstance, attributes } = stream;
                const range = slots[slot];
                if (!range) throw new Error("Missing WebGL2 vertex stream");
                let offset = range.offset + stride * (perInstance ? start : base);
                if (!indexed && !perInstance && streams.length === 1 && stride && !data.readsVertexId) {
                    const skip = Math.floor(offset / stride);
                    offset -= skip * stride;
                    firstVertex += skip;
                }
                const last = inputs[slot];
                if (last && last.buffer === range.buffer && last.offset === offset) continue;
                if (last) {
                    last.buffer = range.buffer;
                    last.offset = offset;
                } else inputs[slot] = { buffer: range.buffer, offset };
                range.buffer.bind(gl.ARRAY_BUFFER);
                for (const a of attributes) {
                    if (!last) {
                        gl.enableVertexAttribArray(a.loc);
                        gl.vertexAttribDivisor(a.loc, perInstance ? 1 : 0);
                    }
                    if (a.integer) gl.vertexAttribIPointer(a.loc, a.size, a.type, stride, offset + a.offset);
                    else gl.vertexAttribPointer(a.loc, a.size, a.type, a.normalized, stride, offset + a.offset);
                }
            }
            applied = p;
            program = data;
            const mode = {
                "point-list": gl.POINTS,
                "line-list": gl.LINES,
                "line-strip": gl.LINE_STRIP,
                "triangle-list": gl.TRIANGLES,
                "triangle-strip": gl.TRIANGLE_STRIP,
            }[p.primitive?.topology ?? "triangle-list"];
            if (indexed) {
                if (current!.index !== index.buffer) {
                    index.buffer.bind(gl.ELEMENT_ARRAY_BUFFER);
                    current!.index = index.buffer;
                }
                gl.drawElementsInstanced(
                    mode,
                    count,
                    index32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT,
                    index.offset + first * (index32 ? 4 : 2),
                    instances,
                );
            } else if (stride) {
                triangleFirst = firstVertex;
                triangleCount = count;
                nextOffset = offset + stride * count;
            } else gl.drawArraysInstanced(mode, firstVertex, count, instances);
        });
    }
    return {
        setPipeline(p: Pipeline) {
            commands.push(() => {
                flushTriangles();
                pipeline = p;
            });
        },
        setVertexBuffer(i: number, buffer: BufferResource, offset = 0) {
            commands.push(() => {
                slots[i] = { buffer, offset };
            });
        },
        setIndexBuffer(buffer: BufferResource, format: string, offset = 0) {
            commands.push(() => {
                index = { buffer, offset };
                index32 = format === "uint32";
            });
        },
        setBindGroup(i: number, group: Group, offsets: Iterable<number> = [], start = 0, length?: number) {
            const plan = group.plan ??= bindingPlan(group);
            const values = plan.dynamic.size ? Array.from(offsets).slice(start, length == null ? undefined : start + length) : [];
            commands.push(() => {
                flushTriangles();
                groups[i] = plan;
                converts = encode.length > 0 || groups.some(g => g?.decode.length > 0);
                dynamicOffsets[i] = values;
            });
        },
        setViewport(x: number, y: number, w: number, h: number, min: number, max: number) {
            commands.push(() => {
                flushTriangles();
                gl.viewport(x, y, w, h);
                gl.depthRange(min, max);
            });
        },
        setScissorRect(x: number, y: number, w: number, h: number) {
            commands.push(() => {
                flushTriangles();
                gl.enable(gl.SCISSOR_TEST);
                gl.scissor(x, y, w, h);
            });
        },
        setBlendConstant(c: GPUColor) {
            const v = color(c);
            commands.push(() => {
                flushTriangles();
                gl.blendColor(...v);
            });
        },
        setStencilReference(n: number) {
            commands.push(() => {
                flushTriangles();
                stencil = n;
            });
        },
        draw(n: number, instances?: number, first?: number, start?: number) {
            draw(n, instances, first, 0, start);
        },
        drawIndexed(n: number, instances?: number, first?: number, base?: number, start?: number) {
            draw(n, instances, first, base, start, true);
        },
        end() {
            commands.push(() => {
                flushTriangles();
                gl.bindVertexArray(null);
                for (const state of arrays.values()) gl.deleteVertexArray(state.vao);
                arrays.clear();
                gl.deleteFramebuffer(fb);
            });
        },
    };
}
