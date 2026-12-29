import { openglIcdModule } from "../../../src/worker/api/openglicd.api";
import { CI_TYPE, CMD_F32, CMD_I32, type GLDrawCommandType } from "../../../src/worker/modules/opengl32/context";
import { openGLRig } from "./opengl-rig";

const flags = globalThis as { __gl32Contexts?: boolean };
/** For afterEach: newerContext turns contexts of version 3.2 on. */
export const resetNewerContexts = (): void => { delete flags.__gl32Contexts; };

export const FRAMEBUFFER = 0x8D40, RENDERBUFFER = 0x8D41, COLOR = 0x8CE0, TEXTURE_2D = 0x0DE1, RGBA = 0x1908, UNSIGNED_BYTE = 0x1401;
/** Where the calls of the rig put their results. */
export const OUT = 0x1000;
export const bits = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

/** A bound context of version 3.2, and ways to make objects in it and to see what it records. */
export function newerContext() {
    const r = openGLRig(openglIcdModule.functions.map(({ name }) => name));
    flags.__gl32Contexts = true;
    [0x2091, 3, 0x2092, 2, 0x9126, 2, 0].forEach((value, i) => r.view.setInt32(OUT + i * 4, value, true));
    r.makeCurrent(r.call("wglCreateContextAttribsARB", 0xdc, 0, OUT));
    const { call, view } = r, ctx = r.context();
    ctx.commands.reset();
    const name = (kind: string): number => { call(`glGen${kind}`, 1, OUT); return view.getUint32(OUT, true); };
    const remove = (kind: string, ...names: number[]): void => { names.forEach((value, i) => view.setUint32(OUT + i * 4, value, true)); call(`glDelete${kind}`, names.length, OUT); };
    const texture = (width: number, height: number, format = RGBA, level = 0): number => {
        const id = name("Textures");
        call("glBindTexture", TEXTURE_2D, id);
        call("glTexImage2D", TEXTURE_2D, level, format, width, height, 0, RGBA, UNSIGNED_BYTE, 0);
        return id;
    };
    const storage = (format: number, width: number, height: number): number => {
        const id = name("Renderbuffers");
        call("glBindRenderbuffer", RENDERBUFFER, id);
        call("glRenderbufferStorage", RENDERBUFFER, format, width, height);
        return id;
    };
    const object = (): number => { const id = name("Framebuffers"); call("glBindFramebuffer", FRAMEBUFFER, id); return id; };
    const attach = (point: number, id: number, level = 0): number => call("glFramebufferTexture2D", FRAMEBUFFER, point, TEXTURE_2D, id, level);
    const attachStorage = (point: number, id: number): number => call("glFramebufferRenderbuffer", FRAMEBUFFER, point, RENDERBUFFER, id);
    const integer = (pname: number): number => { call("glGetIntegerv", pname, OUT); return view.getInt32(OUT, true); };
    const attachment = (target: number, point: number, pname: number): number => {
        view.setInt32(OUT, -7, true);
        call("glGetFramebufferAttachmentParameteriv", target, point, pname, OUT);
        return view.getInt32(OUT, true);
    };
    const renderbuffer = (pname: number): number => { call("glGetRenderbufferParameteriv", RENDERBUFFER, pname, OUT); return view.getInt32(OUT, true); };
    const records = (): { type: GLDrawCommandType; I: Int32Array; F: Float32Array }[] => Array.from({ length: ctx.commands.count }, (_, c) => {
        const I = ctx.commands.i32.slice(c * CMD_I32, (c + 1) * CMD_I32);
        return { type: I[CI_TYPE], I, F: ctx.commands.f32.slice(c * CMD_F32, (c + 1) * CMD_F32) };
    });
    const types = (): GLDrawCommandType[] => records().map(({ type }) => type);
    const error = (): number => call("glGetError");
    const status = (target = FRAMEBUFFER): number => call("glCheckFramebufferStatus", target);
    const triangle = (): void => { call("glBegin", 4); for (let i = 0; i < 3; i++) call("glVertex2f", bits(i), bits(i & 1)); call("glEnd"); };
    return { ...r, ctx, name, remove, texture, storage, object, attach, attachStorage, integer, attachment, renderbuffer, records, types, error, status, triangle };
}
