/** Levels that glGenerateMipmap and GL_GENERATE_MIPMAP make. The filter of WebGL2 is up to its driver, so the scenes allow for its rounding. */

import type { Guest, SceneGL } from "./guest-gl";
import { complete, drawInto, image as emptyImage, painter, start } from "./framebuffers";
import { FLAT, PLACE, type Scene } from "./scenes";
import { drawCubes, everySide, LEVEL_ASKED, SIDES } from "./texture-formats";
import { bothWays, type Page } from "./texture-levels";

const GL_GENERATE_MIPMAP = 0x8191, DXT1 = 0x83F1;
const ROUNDING = 3;

/** Bytes that do not repeat, and a slope, of which every filter keeps the middle. */
export const noise = (count: number, seed = 1): Uint8Array => Uint8Array.from({ length: count }, (_, i) => (i * 167 + seed * 91 + (i >> 3) * 59) & 255);
const slope = (width: number, height: number): Uint8Array => Uint8Array.from({ length: width * height * 4 }, (_, i) => {
    const x = (i >> 2) % width / width, y = Math.floor((i >> 2) / width) / height;
    return [160 * x, 160 * y, 80 * (x + y), 255][i & 3];
});
const picture = ({ gl }: Page, level: number, size: number, seed = 1): void =>
    gl.texImage2D(gl.TEXTURE_2D, level, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, noise(size * size * 4, seed));
const generate = ({ gl }: Page): void => gl.generateMipmap(gl.TEXTURE_2D);
const details = ({ draw }: Page, size: number, ...all: number[]): void => all.forEach(detail => draw(size, detail));

const STORIES: Readonly<Record<string, readonly [story: (page: Page) => void, tolerance?: number]>> = {
    "levels of a whole picture": [page => {
        picture(page, 0, 16);
        generate(page);
        details(page, 16, 0, 1, 2, 3, 4);
        page.filter(page.gl.LINEAR_MIPMAP_LINEAR);
        details(page, 16, 0.5, 1.5, 2.5);
    }],
    "levels of sizes that are not powers of two": [page => {
        const { gl, draw } = page;
        for (const [width, height] of [[12, 12], [10, 4], [1, 6], [13, 13]]) {
            page.texture();
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, slope(width, height));
            generate(page);
            for (const detail of [1, 2, 3]) draw(Math.max(width, height), detail, 0.02);
        }
    }, 8],
    "levels between the base and the last one": [page => {
        const { gl, image } = page;
        image(0, 16, 16);
        picture(page, 1, 8);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 1);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 3);
        generate(page);
        details(page, 8, 0, 1, 2);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
        details(page, 16, 0, 1, 2, 3);
        gl.submit();
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 1000);
        details(page, 16, 0);
        generate(page);
        details(page, 16, 0, 2, 4);
    }],
    "levels made again between draws and batches": [page => {
        const { gl, rectangle } = page;
        picture(page, 0, 8);
        details(page, 8, 0);
        generate(page);
        details(page, 8, 1);
        rectangle(0, 0, 0, 4, 4, [255, 255, 255, 255]);
        details(page, 8, 1);
        generate(page);
        details(page, 8, 1, 2);
        gl.submit();
        rectangle(0, 4, 4, 4, 4, [0, 0, 0, 255]);
        generate(page);
        rectangle(0, 0, 4, 4, 4, [255, 0, 0, 255]);
        generate(page);
        details(page, 8, 1, 2, 3);
        rectangle(1, 0, 0, 2, 2, [0, 255, 0, 255]);
        details(page, 8, 1, 2);
        picture(page, 0, 16, 7);
        generate(page);
        gl.submit();
        details(page, 16, 1, 3);
    }],
    "levels of formats without all components": [page => {
        const { gl } = page;
        for (const [format, components] of [[gl.RGB, 3], [gl.LUMINANCE, 1], [gl.LUMINANCE_ALPHA, 2]]) {
            page.texture();
            gl.texImage2D(gl.TEXTURE_2D, 0, format, 8, 8, 0, format, gl.UNSIGNED_BYTE, noise(8 * 8 * components));
            generate(page);
            details(page, 8, 0, 1, 2);
        }
    }],
};

/** `changed` runs after every call that changes the image at the base level. */
function automatic(page: Page, switchOn: () => void, changed: () => void): void {
    const { gl, rectangle } = page;
    gl.clearColor(1, 0.5, 0.25, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    picture(page, 0, 8);
    switchOn();
    details(page, 8, 0);
    picture(page, 0, 8, 3);
    changed();
    details(page, 8, 1, 2);
    rectangle(0, 0, 0, 4, 8, [0, 0, 255, 255]);
    changed();
    details(page, 8, 1, 3);
    gl.submit();
    // Another level is only what the program brings.
    rectangle(1, 0, 0, 2, 2, [255, 255, 255, 255]);
    details(page, 8, 1, 2);
    gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 4, 0, 56, 56, 4, 4);
    changed();
    details(page, 8, 0, 1);
    gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 56, 56, 8, 8, 0);
    changed();
    details(page, 8, 1, 3);
}
const AUTOMATIC = bothWays("levels that follow the base level by themselves",
    page => automatic(page, () => page.gl.texParameteri(page.gl.TEXTURE_2D, GL_GENERATE_MIPMAP, 1), () => {}),
    page => automatic(page, () => {}, () => generate(page)), { tolerance: ROUNDING });

/** Blocks of one colour each, which every decoder reads alike. */
const COLORS: readonly [packed: number, texel: number[]][] = [[0xF800, [255, 0, 0, 255]], [0x07E0, [0, 255, 0, 255]], [0x001F, [0, 0, 255, 255]], [0xFFFF, [255, 255, 255, 255]]];
const BLOCKS = Uint8Array.from(COLORS.flatMap(([packed]) => [packed & 255, packed >> 8, 0, 0, 0, 0, 0, 0]));
const UNPACKED = Uint8Array.from(Array.from({ length: 64 }, (_, i) => COLORS[(i >> 5) * 2 + (i >> 2 & 1)][1]).flat());
function fromBlocks(page: Page, bring: (gl: SceneGL) => void): void {
    bring(page.gl);
    generate(page);
    details(page, 8, 0, 1, 2, 3);
    page.gl.submit();
    page.rectangle(0, 0, 0, 2, 2, [0, 0, 0, 255]);
    generate(page);
    details(page, 8, 0, 1, 2);
}
const FROM_BLOCKS = bothWays("levels of an image made of blocks",
    page => fromBlocks(page, gl => gl.compressedTexImage2D(gl.TEXTURE_2D, 0, DXT1, 8, 8, 0, BLOCKS)),
    page => fromBlocks(page, gl => gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 8, 8, 0, gl.RGBA, gl.UNSIGNED_BYTE, UNPACKED)), { blocks: true, tolerance: ROUNDING });

const IMAGES: readonly Scene[] = [{
    name: "levels of a picture that was drawn", tolerance: ROUNDING, oneScale: true,
    draw(gl) {
        const { shape, show, toWindow } = start(gl), drawn = emptyImage(gl, 32, 32, gl.RGBA8, 6);
        drawInto(gl, drawn, 32, 32);
        complete(gl);
        gl.clearColor(0.25, 0, 0.5, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        shape([1, 0.5, 0, 1], [0.45, 0.7, -0.3, 0.2]);
        gl.bindTexture(gl.TEXTURE_2D, drawn);
        gl.generateMipmap(gl.TEXTURE_2D);
        // The object still has the image, and the levels do not follow it.
        shape([0, 1, 0, 1], [0.3, 0.3, 0.6, 0.6]);
        toWindow();
        show(drawn, [0.5, 0.5, -0.5, -0.5], 0);
        show(drawn, [0.25, 0.25, 0.25, -0.75], 1);
        gl.submit();
        gl.generateMipmap(gl.TEXTURE_2D);
        show(drawn, [0.25, 0.25, 0.75, -0.75], 1);
        show(drawn, [0.25, 0.25, 0.25, -0.25], 2);
        show(drawn, [0.25, 0.25, 0.75, -0.25], 4);
        show(drawn, [0.25, 0.25, -0.75, 0.25], 5);
    },
}, {
    name: "a level that is drawn to, made again and drawn to", tolerance: ROUNDING, oneScale: true,
    draw(gl) {
        const { show, toWindow } = start(gl), flat = painter(gl, PLACE, FLAT), picture = emptyImage(gl, 16, 16, gl.RGBA8, 5);
        const shape = (...color: [number, number, number, number]) => (...place: [number, number, number, number]): void => flat(place, program => gl.uniform4f(gl.getUniformLocation(program, "shade"), ...color));
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 16, 16, gl.RGBA, gl.UNSIGNED_BYTE, noise(16 * 16 * 4, 5));
        const level = drawInto(gl, picture, 8, 8, 1);
        shape(1, 1, 1, 1)(1, 1, 0, 0);
        gl.generateMipmap(gl.TEXTURE_2D);
        shape(1, 0, 0, 1)(0.5, 0.5, 0.5, 0.5);
        toWindow();
        show(picture, [0.5, 0.5, -0.5, -0.5], 1);
        gl.submit();
        gl.bindFramebuffer(gl.FRAMEBUFFER, level);
        gl.viewport(0, 0, 8, 8);
        gl.generateMipmap(gl.TEXTURE_2D);
        shape(0, 0, 1, 1)(0.5, 0.5, -0.5, -0.5);
        toWindow();
        show(picture, [0.5, 0.5, 0.5, -0.5], 1);
        show(picture, [0.5, 0.5, -0.5, 0.5], 2);
    },
}, {
    name: "levels of a cube map, and a side that is no part of it yet", tolerance: ROUNDING, oneScale: true,
    draw: gl => drawCubes(gl, cube => {
        SIDES.forEach((_, side) => cube.image(side, 0, 4, side * 7));
        gl.generateMipmap(gl.TEXTURE_CUBE_MAP);
        everySide(cube, 1);
        cube.image(2, 0, 4, 120);
        cube.draw(2, 1);
        gl.submit();
        gl.generateMipmap(gl.TEXTURE_CUBE_MAP);
        cube.draw(2, 1);
        everySide(cube, 2);
    }, LEVEL_ASKED),
}, {
    name: "sides of a cube map that make their own levels", tolerance: ROUNDING, oneScale: true,
    draw: gl => oneSide(gl, () => {}, () => gl.generateMipmap(gl.TEXTURE_CUBE_MAP)),
    guest: ({ gl }: Guest) => oneSide(gl, () => gl.texParameteri(gl.TEXTURE_CUBE_MAP, GL_GENERATE_MIPMAP, 1), () => {}),
}];

function oneSide(gl: SceneGL, switchOn: () => void, changed: () => void): void {
    drawCubes(gl, cube => {
        switchOn();
        SIDES.forEach((_, side) => cube.image(side, 0, 4));
        changed();
        everySide(cube, 1);
        cube.image(4, 0, 4, 100);
        cube.rectangle(1, 0, 0, 0, 2, 3);
        changed();
        everySide(cube, 1);
    }, LEVEL_ASKED);
}

export const MIPMAPS: readonly Scene[] = [
    ...Object.entries(STORIES).flatMap(([name, [story, tolerance = ROUNDING]]) => bothWays(name, story, story, { tolerance })), ...AUTOMATIC, ...FROM_BLOCKS, ...IMAGES,
];
