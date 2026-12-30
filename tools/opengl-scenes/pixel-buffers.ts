/** Pixel buffer objects: textures out of buffers, and pixels of the window and of images into them, in the order of the calls. */

import { drawInto, image, start, type Four } from "./framebuffers";
import type { SceneGL } from "./guest-gl";
import { noise } from "./mipmaps";
import type { Scene } from "./scenes";

// The kind with alpha: drivers do not agree about that of the other one.
const DXT1 = 0x83F1, SIDE = 16;
/** Places for pictures of 16 x 16 pixels. */
const cell = (i: number): Four => [SIDE / 64, SIDE / 64, (i % 4) / 2 - 0.75, Math.floor(i / 4) / 2 - 0.75];

/** A yield follows every call that may wait for pixels on their way, which our side then does. */
type Story = (gl: SceneGL) => Generator<void>;
const told = (name: string, story: Story, more: Partial<Scene> = {}): Scene => ({
    name, ...more,
    draw(gl) { for (const _ of story(gl)); },
    async guest({ gl, settled }) { for (const _ of story(gl)) await settled(); },
});

/** A new buffer at a target, with bytes or with room for them. */
function bound(gl: SceneGL, target: number, content: Uint8Array | number): WebGLBuffer {
    const name = gl.createBuffer()!;
    gl.bindBuffer(target, name);
    gl.bufferData(target, content as Uint8Array<ArrayBuffer>, gl.STREAM_DRAW);
    return name;
}

function* images(gl: SceneGL): Generator<void> {
    const { show } = start(gl), pictures = Array.from({ length: 7 }, () => image(gl, SIDE, SIDE)), { TEXTURE_2D, RGBA, RGB, UNSIGNED_BYTE, PIXEL_UNPACK_BUFFER } = gl;
    const use = (i: number): void => gl.bindTexture(TEXTURE_2D, pictures[i]);
    bound(gl, PIXEL_UNPACK_BUFFER, noise(4096));
    use(0);
    gl.texImage2D(TEXTURE_2D, 0, RGBA, SIDE, SIDE, 0, RGBA, UNSIGNED_BYTE, 64);
    show(pictures[0], cell(0));
    use(1);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(TEXTURE_2D, 0, RGB, SIDE - 1, SIDE, 0, RGB, UNSIGNED_BYTE, 3);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    use(2);
    gl.texImage2D(TEXTURE_2D, 0, RGB, SIDE - 3, SIDE, 0, RGB, gl.UNSIGNED_SHORT_5_6_5, 2);
    use(3);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 32);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 4);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 2);
    gl.texImage2D(TEXTURE_2D, 0, RGBA, SIDE, SIDE, 0, RGBA, UNSIGNED_BYTE, 8);
    use(4);
    gl.texSubImage2D(TEXTURE_2D, 0, 3, 5, 10, 8, RGBA, UNSIGNED_BYTE, 100);
    for (const name of [gl.UNPACK_ROW_LENGTH, gl.UNPACK_SKIP_PIXELS, gl.UNPACK_SKIP_ROWS]) gl.pixelStorei(name, 0);
    for (const i of [1, 2, 3, 4]) show(pictures[i], cell(i));
    // The next image of the same buffer after a change, and one more of a buffer that is thrown away.
    use(5);
    gl.texImage2D(TEXTURE_2D, 0, RGBA, SIDE, SIDE, 0, RGBA, UNSIGNED_BYTE, 1024);
    show(pictures[5], cell(5));
    gl.write(PIXEL_UNPACK_BUFFER, 1024, noise(512, 5));
    gl.texSubImage2D(TEXTURE_2D, 0, 0, 0, SIDE, 8, RGBA, UNSIGNED_BYTE, 1024);
    show(pictures[5], cell(6));
    use(6);
    gl.bufferData(PIXEL_UNPACK_BUFFER, noise(1024, 9) as Uint8Array<ArrayBuffer>, gl.STREAM_DRAW);
    gl.texImage2D(TEXTURE_2D, 0, RGBA, SIDE, SIDE, 0, RGBA, UNSIGNED_BYTE, 0);
    gl.bufferData(PIXEL_UNPACK_BUFFER, 1024, gl.STREAM_DRAW);
    gl.bindBuffer(PIXEL_UNPACK_BUFFER, null);
    show(pictures[6], cell(7));
}

function* blocks(gl: SceneGL): Generator<void> {
    const { show } = start(gl), first = image(gl, SIDE, SIDE), second = image(gl, SIDE, SIDE), { TEXTURE_2D, PIXEL_UNPACK_BUFFER } = gl;
    bound(gl, PIXEL_UNPACK_BUFFER, noise(400));
    gl.compressedTexImage2D(TEXTURE_2D, 0, DXT1, SIDE, SIDE, 0, 128, 11);
    gl.compressedTexSubImage2D(TEXTURE_2D, 0, 4, 8, 8, 4, DXT1, 16, 384);
    gl.bindTexture(TEXTURE_2D, first);
    gl.compressedTexImage2D(TEXTURE_2D, 0, DXT1, SIDE, SIDE, 0, 128, 256);
    show(second, cell(0));
    show(first, cell(1));
}

function* readings(gl: SceneGL): Generator<void> {
    const { shape, show, toWindow } = start(gl), pictures = Array.from({ length: 5 }, () => image(gl, SIDE, SIDE)), { TEXTURE_2D, RGBA, UNSIGNED_BYTE, PIXEL_PACK_BUFFER, PIXEL_UNPACK_BUFFER } = gl;
    const bytes = SIDE * SIDE * 4, use = (i: number): void => gl.bindTexture(TEXTURE_2D, pictures[i]);
    use(0);
    gl.texImage2D(TEXTURE_2D, 0, RGBA, SIDE, SIDE, 0, RGBA, UNSIGNED_BYTE, noise(bytes, 3));
    show(pictures[0], cell(0));
    const pixels = bound(gl, PIXEL_PACK_BUFFER, bytes * 3);
    gl.submit();
    gl.readPixels(0, 0, SIDE, SIDE, RGBA, UNSIGNED_BYTE, 0);
    yield;
    // Later than the pixels, which have to stay as they were.
    shape([1, 0, 0, 1], cell(0));
    gl.submit();
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 20);
    gl.pixelStorei(gl.PACK_SKIP_PIXELS, 3);
    gl.pixelStorei(gl.PACK_SKIP_ROWS, 1);
    gl.readPixels(10, 2, 12, 12, RGBA, UNSIGNED_BYTE, bytes);
    yield;
    for (const name of [gl.PACK_ROW_LENGTH, gl.PACK_SKIP_PIXELS, gl.PACK_SKIP_ROWS]) gl.pixelStorei(name, 0);
    // An image of a frame buffer object, whose rows begin at the bottom as well.
    drawInto(gl, pictures[1], SIDE, SIDE);
    show(pictures[0]);
    shape([0, 1, 1, 1], [0.5, 0.25, -0.5, 0.75]);
    gl.submit();
    gl.readPixels(0, 0, SIDE, SIDE, RGBA, UNSIGNED_BYTE, bytes * 2);
    yield;
    toWindow();
    gl.bindBuffer(PIXEL_PACK_BUFFER, null);
    gl.bindBuffer(PIXEL_UNPACK_BUFFER, pixels);
    for (const i of [0, 1, 2]) {
        use(i + 2);
        gl.texImage2D(TEXTURE_2D, 0, RGBA, SIDE, SIDE, 0, RGBA, UNSIGNED_BYTE, bytes * i);
        yield;
        show(pictures[i + 2], cell(4 + i));
    }
}

/** Changes of a buffer between a reading and the use of its pixels, and a second reading into it. */
function* changes(gl: SceneGL): Generator<void> {
    const { shape, show } = start(gl), picture = image(gl, SIDE, SIDE), other = image(gl, SIDE, SIDE), { TEXTURE_2D, RGBA, UNSIGNED_BYTE, PIXEL_PACK_BUFFER, PIXEL_UNPACK_BUFFER, COPY_WRITE_BUFFER } = gl;
    const bytes = SIDE * SIDE * 4;
    gl.texImage2D(TEXTURE_2D, 0, RGBA, SIDE, SIDE, 0, RGBA, UNSIGNED_BYTE, noise(bytes, 4));
    show(other, cell(0));
    const pixels = bound(gl, PIXEL_PACK_BUFFER, bytes), copy = bound(gl, COPY_WRITE_BUFFER, bytes);
    gl.submit();
    gl.readPixels(0, 0, SIDE, SIDE, RGBA, UNSIGNED_BYTE, 0);
    gl.bufferSubData(PIXEL_PACK_BUFFER, 100, noise(300, 6) as Uint8Array<ArrayBuffer>);
    yield;
    shape([0, 0.5, 0, 1], cell(1));
    gl.submit();
    gl.readPixels(SIDE, 0, SIDE, 4, RGBA, UNSIGNED_BYTE, 256);
    gl.copyBufferSubData(PIXEL_PACK_BUFFER, COPY_WRITE_BUFFER, 0, 0, bytes);
    yield;
    gl.readPixels(0, 0, SIDE, SIDE, RGBA, UNSIGNED_BYTE, 0);
    gl.bindBuffer(PIXEL_PACK_BUFFER, null);
    for (const [i, name] of [copy, pixels].entries()) {
        gl.bindBuffer(PIXEL_UNPACK_BUFFER, name);
        gl.bindTexture(TEXTURE_2D, i ? other : picture);
        gl.texImage2D(TEXTURE_2D, 0, RGBA, SIDE, SIDE, 0, RGBA, UNSIGNED_BYTE, 0);
        yield;
        show(i ? other : picture, cell(4 + i));
    }
}

const CORNERS = "in vec2 corner; uniform vec4 place; void main() { gl_Position = vec4((corner * 2.0 - 1.0) * place.xy + place.zw, 0.0, 1.0); }";
const SHADED = "out vec4 result; void main() { result = vec4(fract(gl_FragCoord.xy / 20.0), 0.75, 1.0); }";
/** Pixels that become the corners of triangles: the colour of each is a place. */
function* vertices(gl: SceneGL): Generator<void> {
    const { show } = start(gl), program = gl.program(CORNERS, SHADED, { corner: 1 }), picture = image(gl, 6, 1), { TEXTURE_2D, RGBA, UNSIGNED_BYTE, PIXEL_PACK_BUFFER, ARRAY_BUFFER } = gl;
    const pixels = bound(gl, PIXEL_PACK_BUFFER, 24);
    for (const [i, corners] of [[0, 0, 255, 0, 128, 255, 255, 255, 0, 200, 64, 128], [255, 255, 0, 255, 40, 80, 0, 0, 200, 0, 220, 90]].entries()) {
        gl.bindTexture(TEXTURE_2D, picture);
        gl.texImage2D(TEXTURE_2D, 0, RGBA, 6, 1, 0, RGBA, UNSIGNED_BYTE, Uint8Array.from({ length: 24 }, (_, k) => k % 4 < 2 ? corners[(k >> 2) * 2 + k % 4] : 255));
        show(picture, [6 / 64, 1 / 64, 6 / 64 - 1, 1 / 64 - 1]);
        gl.submit();
        // The second time the arrays have the buffer already.
        gl.readPixels(0, 0, 6, 1, RGBA, UNSIGNED_BYTE, 0);
        yield;
        if (!i) {
            gl.bindBuffer(ARRAY_BUFFER, pixels);
            yield;
            gl.enableVertexAttribArray(1);
            gl.vertexAttribPointer(1, 2, UNSIGNED_BYTE, true, 4, 0);
        }
        gl.useProgram(program);
        gl.uniform4f(gl.getUniformLocation(program, "place"), 0.45, 0.45, i - 0.5, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
    gl.bindBuffer(PIXEL_PACK_BUFFER, null);
}

export const PIXEL_BUFFERS: readonly Scene[] = [
    told("textures whose pixels are in a buffer", images),
    told("blocks from a buffer", blocks, { blocks: true, tolerance: 8 }),
    told("pixels of the window and of an image in a buffer, and in textures again", readings),
    told("a buffer that changes while pixels are on their way to it", changes),
    told("pixels in a buffer that become vertices", vertices, { oneScale: true }),
];
