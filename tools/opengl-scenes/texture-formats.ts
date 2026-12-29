/** Cube maps, images made of S3TC blocks, components that show another one, borders, and pixels of every type. */

import { compressedLayout, texelBytes, unpackTexels } from "../../src/worker/modules/opengl32/texel-layout";
import type { SceneGL } from "./guest-gl";
import type { Scene } from "./scenes";
import { bothWays, type Page } from "./texture-levels";

// ---- Cube maps

/** Directions along s and t and towards the middle, for every side in the order of the targets. */
export const SIDES = [
    [0, 0, -1, 0, -1, 0, 1, 0, 0], [0, 0, 1, 0, -1, 0, -1, 0, 0], [1, 0, 0, 0, 0, 1, 0, 1, 0],
    [1, 0, 0, 0, 0, -1, 0, -1, 0], [1, 0, 0, 0, -1, 0, 0, 0, 1], [-1, 0, 0, 0, -1, 0, 0, 0, -1],
];

interface Cube {
    readonly gl: SceneGL;
    /** Fills the next square with a side. */
    draw(side: number, level: number): void;
    /** Every texel has a colour of its own; `shade` tells images apart. */
    image(side: number, level: number, size: number, shade?: number): void;
    rectangle(side: number, level: number, x: number, y: number, width: number, height: number): void;
}

const whole = ({ image }: Cube, shade?: number): void => SIDES.forEach((_, side) => [4, 2, 1].forEach((size, level) => image(side, level, size, shade)));
export const everySide = ({ draw }: Cube, level = 0): void => SIDES.forEach((_, side) => draw(side, level));

const CUBES: Readonly<Record<string, (cube: Cube) => void>> = {
    "the sides of a cube map and their levels"(cube) {
        whole(cube);
        everySide(cube);
        everySide(cube, 1);
        for (const side of [0, 2, 3, 5]) cube.draw(side, 2);
    },
    "a cube map without one of its sides"(cube) {
        const { gl, image, draw } = cube;
        for (let side = 0; side < 5; side++) image(side, 0, 4);
        gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        draw(0, 0);
        gl.submit();
        draw(1, 0);
        image(5, 0, 4);
        everySide(cube);
        // A side of another size does not fit either.
        image(3, 0, 2);
        draw(3, 0);
        gl.submit();
        image(3, 0, 4, 90);
        everySide(cube);
    },
    "sides that change between the draws"(cube) {
        const { gl, image, rectangle, draw } = cube;
        whole(cube);
        draw(2, 0);
        rectangle(2, 0, 1, 2, 2, 1);
        draw(2, 0);
        draw(3, 0);
        gl.submit();
        rectangle(3, 1, 0, 0, 1, 2);
        draw(3, 1);
        image(4, 0, 4, 120);
        draw(4, 0);
        gl.submit();
        draw(3, 1);
        everySide(cube);
    },
    "all sides of another size between the draws"(cube) {
        const { gl, image, draw } = cube;
        whole(cube);
        draw(1, 0);
        SIDES.forEach((_, side) => [2, 1].forEach((size, level) => image(side, level, size, 100)));
        everySide(cube);
        gl.submit();
        everySide(cube, 1);
    },
    "copies of the framebuffer into sides"(cube) {
        const { gl, draw } = cube, { TEXTURE_CUBE_MAP_POSITIVE_X: first } = gl;
        gl.clearColor(1, 1, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        whole(cube);
        draw(0, 0);
        gl.copyTexSubImage2D(first + 1, 0, 0, 1, 14, 2, 4, 2);
        gl.copyTexImage2D(first + 4, 1, gl.RGBA, 40, 40, 2, 2, 0);
        everySide(cube);
        gl.submit();
        everySide(cube, 1);
    },
};

export function drawCubes(gl: SceneGL, story: (cube: Cube) => void, lookup: string): void {
    const program = gl.program(
        "in vec2 corner; uniform vec2 square; uniform mat3 side; out vec3 at;" +
        "void main() { gl_Position = vec4((corner + square) * 0.5 - 1.0, 0.0, 1.0); at = side * vec3(corner * 2.0 - 1.0, 1.0); }",
        `in vec3 at; uniform samplerCube picture; uniform float level; out vec4 result; void main() { result = ${lookup}; }`, { corner: 0 });
    gl.useProgram(program);
    const [square, sideOf, levelOf] = ["square", "side", "level"].map(name => gl.getUniformLocation(program, name));
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, Float32Array.of(0, 0, 1, 0, 0, 1, 1, 1), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.viewport(0, 0, 64, 64);
    gl.clearColor(0.25, 0.25, 0.25, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_NEAREST);
    // The other binding of the unit, which the program does not read.
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    const texels = (side: number, level: number, width: number, height: number, shade: number): Uint8Array =>
        Uint8Array.from({ length: width * height * 4 }, (_, i) => [side * 40 + (i >> 2) % width * 10, Math.floor((i >> 2) / width) * 60, level * 60 + shade, 255][i & 3]);
    let index = 0;
    story({
        gl,
        draw(side, level) {
            gl.uniform2f(square, index % 4, Math.floor(index++ / 4));
            gl.uniformMatrix3fv(sideOf, false, SIDES[side]);
            gl.uniform1f(levelOf, level);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        },
        image: (side, level, size, shade = 0) => gl.texImage2D(
            gl.TEXTURE_CUBE_MAP_POSITIVE_X + side, level, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, texels(side, level, size, size, shade)),
        rectangle: (side, level, x, y, width, height) => gl.texSubImage2D(
            gl.TEXTURE_CUBE_MAP_POSITIVE_X + side, level, x, y, width, height, gl.RGBA, gl.UNSIGNED_BYTE, texels(side, level, width, height, 130)),
    });
    if (index > 16) throw new Error("the story has too many squares");
}

export const LEVEL_ASKED = "textureLod(picture, at, level)";
const cubes = Object.entries(CUBES).map(([name, story]): Scene => ({ name, oneScale: true, draw: gl => drawCubes(gl, story, LEVEL_ASKED) }));

// ---- Blocks

const DXT1_RGB = 0x83F0, DXT1 = 0x83F1, DXT3 = 0x83F2, DXT5 = 0x83F3;
/** Between the colours in the middle of a block as a graphics card makes them and as we do. */
const DECODERS_DIFFER = 6;

/** Blocks with every index, in both orders of the end colours. Those are pure colours, of which every decoder makes the same. */
function blocks(format: number, width: number, height: number, seed: number): Uint8Array {
    const data = new Uint8Array(texelBytes(compressedLayout(format), width, height)), view = new DataView(data.buffer);
    const next = (values: number): number => ((seed = Math.imul(seed, 1103515245) + 12345) >>> 16) % values;
    const color = (): number => next(2) * 0xF800 | next(2) * 0x07E0 | next(2) * 0x001F;
    const alphaBytes = format === DXT1 || format === DXT1_RGB ? 0 : 8;
    for (let at = 0; at < data.length; at += alphaBytes + 8) {
        for (let i = 0; i < alphaBytes; i++) data[at + i] = next(256);
        view.setUint16(at + alphaBytes, color(), true);
        view.setUint16(at + alphaBytes + 2, color(), true);
        for (let i = 4; i < 8; i++) data[at + alphaBytes + i] = next(256);
    }
    return data;
}

type Upload = (target: number, level: number, format: number, width: number, height: number, data: Uint8Array) => void;
interface BlockPage extends Page {
    /** An image, for WebGL2 as RGBA where the story does something that it refuses for blocks. */
    readonly packed: Upload;
}

const packedLevels = ({ gl, packed }: BlockPage, format: number, sizes: readonly (readonly [number, number])[], seed: number): void =>
    sizes.forEach(([width, height], level) => packed(gl.TEXTURE_2D, level, format, width, height, blocks(format, width, height, seed + level)));
const EIGHT = [[8, 8], [4, 4], [2, 2], [1, 1]] as const;

const BLOCKS: Readonly<Record<string, (page: BlockPage) => void>> = {
    "every format of blocks with its levels"(page) {
        [DXT1_RGB, DXT1, DXT3, DXT5].forEach((format, i) => {
            if (i) page.texture();
            packedLevels(page, format, EIGHT, i * 10 + 1);
            for (const detail of [0, 1, 2, 3]) page.draw(8, detail);
        });
    },
    "rectangles of blocks between the draws"(page) {
        const { gl, draw } = page;
        const rectangle = (level: number, x: number, y: number, width: number, height: number, seed: number): void =>
            gl.compressedTexSubImage2D(gl.TEXTURE_2D, level, x, y, width, height, DXT5, blocks(DXT5, width, height, seed));
        packedLevels(page, DXT5, EIGHT, 5);
        draw(8, 0);
        rectangle(0, 4, 0, 4, 8, 20);
        draw(8, 0);
        rectangle(2, 0, 0, 2, 2, 21);
        draw(8, 2);
        gl.submit();
        rectangle(0, 0, 4, 4, 4, 22);
        rectangle(1, 0, 0, 4, 4, 23);
        for (const detail of [0, 1, 2]) draw(8, detail);
        gl.submit();
        draw(8, 0);
    },
};

/** WebGL2 gets the texels of these. */
const UNPACKED: typeof BLOCKS = {
    "images that end inside a block"(page) {
        const { gl, packed, draw, filter } = page;
        packedLevels(page, DXT1, [[6, 5], [3, 2], [1, 1]], 30);
        for (const detail of [0, 1, 2]) draw(6, detail);
        gl.submit();
        // Without its first level the rest of this one begins with whole blocks.
        page.texture();
        packedLevels(page, DXT1_RGB, [[9, 8], [4, 4], [2, 2], [1, 1]], 40);
        draw(8, 1);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 1);
        for (const detail of [0, 1, 2]) draw(4, detail);
        packed(gl.TEXTURE_2D, 0, DXT1_RGB, 8, 8, blocks(DXT1_RGB, 8, 8, 50));
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
        filter(gl.NEAREST);
        draw(8, 0);
    },
    "single texels into an image of blocks"(page) {
        const { gl, draw, rectangle } = page;
        packedLevels(page, DXT1_RGB, EIGHT, 60);
        for (const detail of [0, 1]) draw(8, detail);
        rectangle(0, 0, 4, 4, 4, [255, 0, 255, 255]);
        for (const detail of [0, 1]) draw(8, detail);
        gl.submit();
        for (const detail of [0, 1, 2]) draw(8, detail);
    },
    "a copy of the framebuffer into an image of blocks"(page) {
        const { gl, draw } = page;
        gl.clearColor(1, 1, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        packedLevels(page, DXT5, EIGHT, 70);
        draw(8, 0);
        gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 4, 0, 40, 40, 4, 8);
        for (const detail of [0, 1]) draw(8, detail);
        gl.submit();
        for (const detail of [0, 1]) draw(8, detail);
    },
};

const asBlocks = (gl: SceneGL): Upload => (target, level, format, width, height, data) => gl.compressedTexImage2D(target, level, format, width, height, 0, data);
const asTexels = (gl: SceneGL): Upload => (target, level, format, width, height, data) =>
    gl.texImage2D(target, level, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, unpackTexels(data, width, height, format));

/** Browsers give alpha 0 for the transparent texels of the RGB format, which has no alpha. */
const asBrowserBlocks = (gl: SceneGL): Upload => (target, level, format, ...image) => (format === DXT1_RGB ? asTexels : asBlocks)(gl)(target, level, format, ...image);

const blockScenes = (stories: typeof BLOCKS, reference: (gl: SceneGL) => Upload): Scene[] => Object.entries(stories).flatMap(([name, story]) =>
    bothWays(name, page => story({ ...page, packed: asBlocks(page.gl) }), page => story({ ...page, packed: reference(page.gl) }),
        { blocks: true, tolerance: DECODERS_DIFFER }));

const cubeOfBlocks: Scene = {
    name: "a cube map of blocks", oneScale: true, blocks: true, tolerance: DECODERS_DIFFER,
    draw: gl => drawCubes(gl, cube => {
        SIDES.forEach((_, side) => [8, 4, 2, 1].forEach((size, level) =>
            asBlocks(gl)(gl.TEXTURE_CUBE_MAP_POSITIVE_X + side, level, DXT1, size, size, blocks(DXT1, size, size, side * 4 + level))));
        everySide(cube);
        everySide(cube, 1);
        for (const side of [1, 4]) cube.draw(side, 2);
    }, LEVEL_ASKED),
};

const chosenLevel: Scene = {
    name: "the level of a cube map that fits its size on the screen", oneScale: true,
    draw: gl => drawCubes(gl, cube => {
        SIDES.forEach((_, side) => [32, 16, 8, 4, 2, 1].forEach((size, level) => cube.image(side, level, size)));
        everySide(cube);
    }, "texture(picture, at) + level * 0.0"),
};

// ---- Components

const LETTERS = "RGBA01", SWIZZLES = [0x1903, 0x1904, 0x1905, 0x1906, 0, 1], GL_TEXTURE_SWIZZLE_R = 0x8E42;
const ALPHA8 = 0x803C, INTENSITY8 = 0x804B, R8 = 0x8229, RG8 = 0x822B, GL_RG = 0x8227, GL_LUMINANCE = 0x1909;

/** An image of 8 x 8. */
interface Picture {
    upload(gl: SceneGL): void;
    /** What a sample of it is before any swizzle, as RGBA. */
    readonly texels: Uint8Array;
}

/** `order` says which of its bytes, or 0 or 1, are the components of a sample. */
function bytesPicture(internalFormat: number, format: number, bytes: number, order: string, seed: number): Picture {
    const data = Uint8Array.from({ length: 64 * bytes }, () => (seed = Math.imul(seed, 1103515245) + 12345) >>> 16);
    const wide = Uint8Array.from({ length: 256 }, (_, i) => (i & 3) < bytes ? data[(i >> 2) * bytes + (i & 3)] : 0);
    return { upload: gl => gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, 8, 8, 0, format, gl.UNSIGNED_BYTE, data), texels: inOrder(wide, order) };
}

function blockPicture(format: number, seed: number): Picture {
    const data = blocks(format, 8, 8, seed);
    return { upload: gl => gl.compressedTexImage2D(gl.TEXTURE_2D, 0, format, 8, 8, 0, data), texels: unpackTexels(data, 8, 8, format) };
}

const inOrder = (texels: Uint8Array, order: string): Uint8Array =>
    texels.map((_, i) => { const from = LETTERS.indexOf(order[i & 3]); return from < 4 ? texels[(i & ~3) + from] : (from - 4) * 255; });

/** Draws with an order such as "111G", and with `want` where the fixed functions make something else of it. */
type Show = (order: string, want?: string) => void;
type SwizzleStory = (page: Page, open: (picture: Picture) => Show) => void;

function playOrders(page: Page, story: SwizzleStory, hasSwizzles: boolean): void {
    const { gl } = page;
    story(page, ({ upload, texels }) => {
        page.texture();
        page.filter(gl.NEAREST);
        if (hasSwizzles) upload(gl);
        return (order, want = order) => {
            if (hasSwizzles) [...order].forEach((letter, i) => gl.texParameteri(gl.TEXTURE_2D, GL_TEXTURE_SWIZZLE_R + i, SWIZZLES[LETTERS.indexOf(letter)]));
            else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 8, 8, 0, gl.RGBA, gl.UNSIGNED_BYTE, inOrder(texels, want));
            page.draw(8, 0);
        };
    });
}

/** WebGL2 has no swizzles and gets texels in the order that they ask for. */
const swizzled = (name: string, story: SwizzleStory): Scene[] => bothWays(
    name, page => playOrders(page, story, true), page => playOrders(page, story, false), { blocks: true, tolerance: DECODERS_DIFFER });

const [RGBA, RGB, RED] = [0x1908, 0x1907, 0x1903];
const SWIZZLED: readonly Scene[] = [
    ...swizzled("components that show another one", ({ gl }, open) => {
        const texels = open(bytesPicture(RGBA, RGBA, 4, "RGBA", 3));
        for (const order of ["RGBA", "ABGR", "111G", "0R1A"]) texels(order);
        gl.submit();
        for (const order of ["0R1A", "GGGG", "RGBA"]) texels(order);
        const letters = open(blockPicture(DXT1, 7));
        for (const order of ["111G", "RGBA", "RRRG", "BBB1"]) letters(order);
        open(blockPicture(DXT5, 8))("ARGB");
    }),
    swizzled("formats without all components, in a shader", (_, open) => {
        for (const picture of [bytesPicture(R8, RED, 1, "R001", 11), bytesPicture(RG8, GL_RG, 2, "RG01", 12), bytesPicture(RGB, RGBA, 4, "RGB1", 13), blockPicture(DXT1_RGB, 14)]) {
            const show = open(picture);
            for (const order of ["RGBA", "RRRG", "111R", "BAGA"]) show(order);
        }
    })[0],
    swizzled("components that the texture functions leave alone", (_, open) => {
        const noAlpha = open(bytesPicture(RGB, RGBA, 4, "RGB1", 21));
        noAlpha("RGBA");
        noAlpha("111G", "1111");
        open(bytesPicture(R8, RED, 1, "R001", 22))("RRRR", "RRR1");
        const onlyAlpha = open(bytesPicture(ALPHA8, 0x1906, 1, "000R", 23));
        onlyAlpha("RGBA");
        onlyAlpha("111A", "000A");
        const all = open(bytesPicture(INTENSITY8, GL_LUMINANCE, 1, "RRRR", 24));
        all("RGBA");
        all("111R");
    })[1],
];

// ---- Borders

/** Draws a picture that goes on in these ways behind its edges, from the coordinate `start` on. */
type ShowEdges = (wrapS: number, wrapT: number, start: number) => void;
/** `want` is the border as RGBA, where the format makes another one of it. */
type BorderStory = (page: Page, open: (picture: Picture, filter: number, border: readonly number[], want?: readonly number[]) => ShowEdges) => void;

const REPEAT = 0x2901, CLAMP_TO_EDGE = 0x812F, CLAMP_TO_BORDER = 0x812D, NEAREST = 0x2600, LINEAR = 0x2601, GL_TEXTURE_BORDER_COLOR = 0x1004;

/** The texel at `x` of a row of 8, -1 for the border. */
const texelAt = (x: number, wrap: number): number =>
    wrap === REPEAT ? x & 7 : wrap === CLAMP_TO_EDGE ? Math.min(7, Math.max(0, x)) : x === (x & 7) ? x : -1;

/** The picture in the middle of an image of 24 x 24, with what is around it. */
const surrounded = (texels: Uint8Array, border: readonly number[], wrapS: number, wrapT: number): Uint8Array => Uint8Array.from({ length: 24 * 24 * 4 }, (_, i) => {
    const s = texelAt((i >> 2) % 24 - 8, wrapS), t = texelAt(Math.floor((i >> 2) / 24) - 8, wrapT);
    return s < 0 || t < 0 ? border[i & 3] * 255 : texels[(t * 8 + s) * 4 + (i & 3)];
});

function playBorders(page: Page, story: BorderStory, hasBorders: boolean): void {
    const { gl } = page;
    story(page, ({ upload, texels }, filter, border, want = border) => {
        page.texture();
        page.filter(filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
        if (hasBorders) {
            upload(gl);
            gl.texParameterfv(gl.TEXTURE_2D, GL_TEXTURE_BORDER_COLOR, Float32Array.from(border));
        }
        return (wrapS, wrapT, start) => {
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, hasBorders ? wrapS : CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, hasBorders ? wrapT : CLAMP_TO_EDGE);
            if (!hasBorders) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 24, 24, 0, gl.RGBA, gl.UNSIGNED_BYTE, surrounded(texels, want, wrapS, wrapT));
            if (hasBorders) page.draw(8, -1, start);
            else page.draw(24, -1, (start + 1) / 3);
        };
    });
}

/** WebGL2 has no borders and gets an image that contains them. */
const bordered = (name: string, story: BorderStory): Scene[] => bothWays(name, page => playBorders(page, story, true), page => playBorders(page, story, false), { tolerance: 2 });

const BORDERED: readonly Scene[] = [
    ...bordered("a border behind the edges", ({ gl }, open) => {
        for (const filter of [NEAREST, LINEAR]) {
            const show = open(bytesPicture(RGBA, RGBA, 4, "RGBA", 31), filter, [1, 0.6, 0, 0.2]);
            for (const start of [-0.5, 0.5]) {
                show(CLAMP_TO_BORDER, CLAMP_TO_BORDER, start);
                show(CLAMP_TO_BORDER, REPEAT, start);
                show(CLAMP_TO_EDGE, CLAMP_TO_BORDER, start);
            }
            gl.submit();
        }
    }),
    ...bordered("borders of formats without all components", (_, open) => {
        const color = [0.2, 0.4, 0.6, 0.8];
        open(bytesPicture(RGB, RGBA, 4, "RGB1", 32), LINEAR, color, [0.2, 0.4, 0.6, 1])(CLAMP_TO_BORDER, CLAMP_TO_BORDER, -0.5);
        open(bytesPicture(ALPHA8, 0x1906, 1, "000R", 33), LINEAR, color, [0, 0, 0, 0.8])(CLAMP_TO_BORDER, REPEAT, -0.5);
        open(bytesPicture(INTENSITY8, GL_LUMINANCE, 1, "RRRR", 34), LINEAR, color, [0.2, 0.2, 0.2, 0.2])(REPEAT, CLAMP_TO_BORDER, -0.5);
        open(bytesPicture(0x8040, GL_LUMINANCE, 1, "RRR1", 35), LINEAR, color, [0.2, 0.2, 0.2, 1])(CLAMP_TO_BORDER, CLAMP_TO_BORDER, 0.5);
        open(bytesPicture(0x8045, 0x190A, 2, "RRRG", 36), LINEAR, color, [0.2, 0.2, 0.2, 0.8])(CLAMP_TO_BORDER, CLAMP_TO_BORDER, 0.5);
        // What is stored has values from 0 to 1.
        open(bytesPicture(RGBA, RGBA, 4, "RGBA", 37), NEAREST, [2, 0, -1, 1], [1, 0, 0, 1])(CLAMP_TO_BORDER, CLAMP_TO_BORDER, 0.5);
        open(bytesPicture(RGBA, RGBA, 4, "RGBA", 38), NEAREST, [0, 0, 0, 0])(CLAMP_TO_BORDER, CLAMP_TO_BORDER, 0.5);
    }),
];

// ---- Client pixels

const BGRA = 0x80E1, UNPACK_SWAP_BYTES = 0x0CF0;

/** Numbers with these bits for each component of the format, the first one highest. */
function numbersPicture(format: number, type: number, bits: readonly number[], order: string, seed: number, swapped = false): Picture {
    const total = bits.reduce((sum, one) => sum + one, 0), wide = new Uint8Array(256).fill(255), view = new DataView(new ArrayBuffer(64 * total / 8));
    for (let i = 0; i < 64; i++) {
        let number = 0;
        bits.forEach((size, k) => {
            const value = ((seed = Math.imul(seed, 1103515245) + 12345) >>> 16) % 2 ** size;
            number = number * 2 ** size + value;
            wide[i * 4 + k] = Math.round(value * 255 / (2 ** size - 1));
        });
        if (total === 16) view.setUint16(i * 2, number, !swapped);
        else view.setUint32(i * 4, number, !swapped);
    }
    return {
        texels: inOrder(wide, order),
        upload(gl) {
            gl.pixelStorei(UNPACK_SWAP_BYTES, +swapped);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 8, 8, 0, format, type, new Uint8Array(view.buffer));
            gl.pixelStorei(UNPACK_SWAP_BYTES, 0);
        },
    };
}

function floatsPicture(seed: number): Picture {
    const texels = Uint8Array.from({ length: 256 }, () => (seed = Math.imul(seed, 1103515245) + 12345) >>> 16);
    return { texels, upload: gl => gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 8, 8, 0, gl.RGBA, gl.FLOAT, Float32Array.from(texels, value => value / 255)) };
}

/** Types and orders that WebGL2 does not have: it gets bytes. */
const TYPED: readonly Scene[] = swizzled("pixels of types with several components in one number, and floats", ({ gl }, open) => {
    for (const picture of [
        numbersPicture(RGB, 0x8363, [5, 6, 5], "RGBA", 41), numbersPicture(RGB, 0x8363, [5, 6, 5], "RGBA", 42, true),
        numbersPicture(RGBA, 0x8034, [5, 5, 5, 1], "RGBA", 43), numbersPicture(BGRA, 0x8033, [4, 4, 4, 4], "BGRA", 44, true),
        numbersPicture(BGRA, 0x8035, [8, 8, 8, 8], "BGRA", 45), numbersPicture(RGBA, 0x8367, [8, 8, 8, 8], "ABGR", 46),
        numbersPicture(BGRA, 0x8367, [8, 8, 8, 8], "GBAR", 47), numbersPicture(RGBA, 0x8036, [10, 10, 10, 2], "RGBA", 48, true),
    ]) open(picture)("RGBA");
    gl.submit();
    open(floatsPicture(49))("RGBA");
});

export const TEXTURE_FORMATS: readonly Scene[] = [
    ...cubes, chosenLevel, cubeOfBlocks, ...blockScenes(BLOCKS, asBrowserBlocks), ...blockScenes(UNPACKED, asTexels), ...SWIZZLED, ...BORDERED, ...TYPED,
];
