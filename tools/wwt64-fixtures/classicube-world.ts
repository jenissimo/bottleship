import { gzipSync } from "node:zlib";
import { join, resolve, relative, isAbsolute } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";

// Small, asymmetric ClassicWorld scene for camera, picking and save/load tests.
export function createWorld() {
    const side = 32;
    const blocks = Buffer.alloc(side ** 3);
    const put = (x: number, y: number, z: number, block: number) => {
        blocks[(y * side + z) * side + x] = block;
    };
    for (let x = 0; x < side; ++x) for (let z = 0; z < side; ++z) {
        for (let y = 0; y < 8; ++y) put(x, y, z, y < 6 ? 1 : y === 6 ? 3 : 2);
        if (x === 0 || x === side - 1 || z === 0 || z === side - 1) put(x, 8, z, 4);
        if (x >= 18 && x <= 24 && z >= 10 && z <= 15) put(x, 7, z, 9);
    }
    for (let i = 0; i < 6; i++) {
        for (let j = 0; j <= i; j++) for (let x = 8; x <= 12; x++) put(x, 8 + j, 16 - i, 21 + i);
        for (let x = 14; x <= 19; x++) put(x, 8 + i, 6, i === 4 ? 20 : 45);
    }
    for (const [x, z] of [[22, 18], [6, 8], [25, 6]]) {
        for (let y = 8; y <= 12; y++) put(x, y, z, 17);
        for (let dx = -2; dx <= 2; ++dx) for (let dz = -2; dz <= 2; ++dz) {
            if (Math.abs(dx) + Math.abs(dz) < 4) put(x + dx, 12, z + dz, 18);
            if (Math.abs(dx) + Math.abs(dz) < 3) put(x + dx, 13, z + dz, 18);
        }
    }
    for (let x = 15; x <= 17; x++) put(x, 8, 17, 5);
    const nbt: Buffer[] = [];
    const tag = (id: number, key: string, ...value: number[]) =>
        nbt.push(Buffer.from([id, 0, key.length]), Buffer.from(key), Buffer.from(value));
    tag(10, "ClassicWorld");
    tag(1, "FormatVersion", 1);
    tag(7, "UUID", 0, 0, 0, 16);
    nbt.push(Buffer.from("3fe045fe647245c18607b1f39c2c771f", "hex"));
    for (const key of "XYZ") tag(2, key, 0, side);
    tag(10, "Spawn");
    tag(2, "X", 0, 16);
    tag(2, "Y", 0, 8);
    tag(2, "Z", 0, 21);
    tag(1, "H", 0);
    tag(1, "P", 12);
    nbt.push(Buffer.from([0]));
    tag(7, "BlockArray", 0, 0, 128, 0);
    nbt.push(blocks, Buffer.from([0]));
    return gzipSync(Buffer.concat(nbt));
}

if (import.meta.main) {
    const root = resolve(process.argv[2] || ".");
    const rel = relative(resolve(import.meta.dir, "../.."), root);
    if (!isAbsolute(rel) && !rel.startsWith("..")) throw new Error("Use a game directory outside the checkout");
    mkdirSync(join(root, "maps"), { recursive: true });
    writeFileSync(join(root, "maps", "astra.cw"), createWorld(), { flag: "wx" });
    writeFileSync(join(root, "options.txt"), [
        "window-width=640", "window-height=480", "viewdist=32", "fpslimit=LimitVSync",
        "musicvolume=0", "soundsvolume=75", "",
    ].join("\r\n"), { flag: "wx" });
}
