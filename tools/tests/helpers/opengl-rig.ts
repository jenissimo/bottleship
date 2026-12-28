import { opengl32Module } from "../../../src/worker/api/opengl32.api";
import { Mem } from "../../../src/worker/core/memory/mem-accessor";
import { OpenGL32 } from "../../../src/worker/modules/opengl32";

const HEAP = 0x10000;
const NAME = 0x800;

/** The opengl32 module over plain memory, with a stub table that knows the declared functions and
 *  answers whether a handler stands behind each. */
export function openGLRig(driverFunctions: readonly string[] = []) {
    const mem = new Uint8Array(1 << 20);
    Mem.bind(() => mem);
    let next = HEAP;
    const freed: number[] = [];
    const stubs = new Map<string, number>();
    const declare = (module: string, names: readonly string[]) => names.forEach(name => stubs.set(`${module}:${name}`, 0x21000000 + stubs.size * 16));
    declare("opengl32", opengl32Module.functions.map(({ name }) => name));
    declare("openglicd", driverFunctions);
    const nameAt = (address: number) => [...stubs].find(([, at]) => at === address)?.[0].split(":")[1];
    const gl = new OpenGL32();
    const process = {
        getCurrentMemory: () => mem,
        memory: {
            alloc: (size: number, _kind?: string, _perms?: string, alignment = 16) => {
                const at = Math.ceil(next / alignment) * alignment;
                next = at + size;
                return at;
            },
            free: (address: number) => { freed.push(address); },
        },
        dispatcher: {
            thunkGenerator: {
                getDataExportAddress: () => undefined,
                getExportAddress: (key: string) => stubs.get(key),
                getStubByAddress: (address: number) => ({ functionId: address }),
            },
            getImplementationInfo: (functionId: number) => gl.exports[nameAt(functionId) ?? ""] ? {} : null,
        },
        getModule: (name: string) => name === "opengl32" ? gl : undefined,
    };
    gl.initialize(process as never);
    const call = (name: string, ...args: number[]): number => (gl.exports[name]!({ esp: 0 } as never, mem, args as never) as number) >>> 0;
    const writeText = (text: string, at = NAME): number => {
        mem.set(new TextEncoder().encode(`${text}\0`), at);
        return at;
    };
    return {
        gl, mem, call, writeText, freed,
        view: new DataView(mem.buffer),
        context: () => gl.getContext()!,
        readText: (address: number): string | null => address ? new TextDecoder().decode(mem.subarray(address, mem.indexOf(0, address))) : null,
        makeCurrent: (hglrc: number) => call("wglMakeCurrent", 0xdc, hglrc),
        procAddress: (name: string) => call("wglGetProcAddress", writeText(name)),
        nameOf: nameAt,
    };
}
