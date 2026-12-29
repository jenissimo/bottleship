/** Scenes of the other files whose draws from arrays go other ways on our side: vertex by vertex, and through display lists. */

import type { Guest, SceneGL } from "./guest-gl";
import type { Scene } from "./scenes";

type Way = (guest: Guest, mode: number, first: number, count: number) => void;

const COMPILE = 0x1300, LIST = 77;
const [VERTEX_ARRAY, NORMAL_ARRAY, COLOR_ARRAY, FOG_COORD_ARRAY, SECONDARY_COLOR_ARRAY, TEXTURE_COORD_ARRAY] = [0x8074, 0x8075, 0x8076, 0x8457, 0x845E, 0x8078];

function primitive({ call }: Guest, mode: number, count: number, vertex: (i: number) => void): void {
    call("glBegin", mode);
    for (let i = 0; i < count; i++) vertex(i);
    call("glEnd");
}
function listed({ call }: Guest, draw: () => void): void {
    call("glNewList", LIST, COMPILE);
    draw();
    call("glEndList");
    call("glCallList", LIST);
}

const elements: Way = (guest, mode, first, count) => primitive(guest, mode, count, i => guest.call("glArrayElement", first + i));
const listedDraw: Way = ({ call }, mode, first, count) => call("glDrawArrays", mode, first, count);
const inList = (way: Way): Way => (guest, ...draw) => listed(guest, () => way(guest, ...draw));

/** The fixed arrays that a scene has set up, as calls for each vertex. They lie in client memory without gaps, as floats. */
class FixedArrays {
    private readonly pointers = new Map<number, { size: number; address: number }>();
    private readonly on = new Set<number>();
    private set = 0;

    follow(name: string, args: number[]): void {
        const [first, , , address] = args;
        switch (name) {
            case "glVertexPointer": this.pointers.set(VERTEX_ARRAY, { size: first, address }); break;
            case "glColorPointer": this.pointers.set(COLOR_ARRAY, { size: first, address }); break;
            case "glSecondaryColorPointer": this.pointers.set(SECONDARY_COLOR_ARRAY, { size: 3, address }); break;
            case "glNormalPointer": this.pointers.set(NORMAL_ARRAY, { size: 3, address: args[2] }); break;
            case "glFogCoordPointer": this.pointers.set(FOG_COORD_ARRAY, { size: 1, address: args[2] }); break;
            case "glTexCoordPointer": this.pointers.set(TEXTURE_COORD_ARRAY + this.set * 0x10000, { size: first, address }); break;
            case "glClientActiveTexture": this.set = first - 0x84C0; break;
            case "glEnableClientState": this.on.add(first === TEXTURE_COORD_ARRAY ? first + this.set * 0x10000 : first); break;
            case "glDisableClientState": this.on.delete(first === TEXTURE_COORD_ARRAY ? first + this.set * 0x10000 : first); break;
        }
    }

    readonly calls: Way = (guest, mode, first, count) => primitive(guest, mode, count, i => {
        // The position comes last: it makes the vertex.
        for (const array of [...this.on].sort((a, b) => b - a)) {
            const { size, address } = this.pointers.get(array)!, at = address + (first + i) * size * 4, { call } = guest;
            switch (array) {
                case VERTEX_ARRAY: call(`glVertex${size}fv`, at); break;
                case COLOR_ARRAY: call(`glColor${size}fv`, at); break;
                case NORMAL_ARRAY: call("glNormal3fv", at); break;
                case SECONDARY_COLOR_ARRAY: call("glSecondaryColor3fv", at); break;
                case FOG_COORD_ARRAY: call("glFogCoordfv", at); break;
                default: call(`glMultiTexCoord${size}fv`, 0x84C0 + (array >> 16), at);
            }
        }
    });
}

/** The scene with its draws going one way after the other, beginning with the one that `start` says. */
function other(scene: Scene, title: string, waysOf: (arrays: FixedArrays) => readonly Way[], start = 0): Scene {
    return {
        ...scene, name: `${scene.name}: ${title}`,
        async guest(guest) {
            const arrays = new FixedArrays(), ways = waysOf(arrays);
            let next = start;
            const call: Guest["call"] = (name, ...args) => { arrays.follow(name, args); return guest.call(name, ...args); };
            const drawArrays = (...draw: [number, number, number]): void => ways[next++ % ways.length]({ ...guest, call }, ...draw);
            const gl = new Proxy(guest.gl, { get: (target, name) => name === "drawArrays" ? drawArrays : Reflect.get(target, name) }) as SceneGL;
            if (scene.guest) await scene.guest({ ...guest, gl, call });
            else scene.draw(gl);
        },
    };
}

/** With the arrays of the fixed functions every way is open. */
const everyWay = (scene: Scene): Scene => other(scene, "in every other way", arrays => [elements, arrays.calls, inList(listedDraw), inList(elements), inList(arrays.calls)]);
const singleVertices = (scene: Scene): Scene => other(scene, "vertex by vertex", () => [elements]);
const throughLists = (scene: Scene): Scene => other(scene, "through lists", () => [inList(listedDraw), inList(elements)]);

/** `fixed` have client arrays of the fixed functions, `free` any arrays. */
export function vertexByVertex(fixed: readonly Scene[], free: readonly Scene[]): Scene[] {
    return [...fixed.map(everyWay), ...free.flatMap(scene => [singleVertices(scene), throughLists(scene)])];
}