/**
 * Pictures of a level for comparing two builds pixel by pixel. The game runs with a fixed time per
 * frame and takes them itself after a counted number of frames, so neither the length of the start
 * nor the frame rate has a part in them.
 *
 *   WGB=<bundle> GAME=quake2 MAP=base1 OUT=<folder> NAME=<build> \
 *     bun tools/harness.ts run tools/harness/diagnostics/level-pictures.harness.ts
 *   bun tools/harness/diagnostics/picture-diff.ts <a.tga> <b.tga> [picture.png]
 *
 *   FRAMES=128,64  frames before each picture (default 128,128)
 *   GAME           quake2 or quake3, for games on these engines as well
 *   ARGS           more arguments for the game, before the map
 *   FOLDER         where the game puts its pictures, if it is not the default of the engine
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { harness } from "../../harness";

type Engine = { folder: string; start(map: string): string; wait(frames: number): string; end: string };
const repeat = (text: string, count: number): string => Array(count).fill(text).join(";");

const ENGINES: Record<string, Engine> = {
    quake2: {
        folder: "C:\\baseq2\\scrnshot",
        start: map => `+set fixedtime 25 +set scr_showpause 0 +set s_initsound 0 +alias w8 "${repeat("wait", 8)}" +map ${map}`,
        wait: frames => [...Array(frames >> 3).fill("w8"), ...Array(frames & 7).fill("wait")].join(";"),
        end: "paused 1",
    },
    quake3: {
        folder: "C:\\base\\screenshots",
        start: map => `+set s_initsound 0 +devmap ${map} +set fixedtime 25`,
        wait: frames => `wait ${frames}`,
        end: "",
    },
};

const { WGB, MAP, OUT, NAME = "build", GAME = "quake2", FRAMES = "128,128", ARGS = "" } = process.env;
const engine = ENGINES[GAME];
if (!WGB || !MAP || !OUT || !engine) throw new Error(`Set WGB, MAP and OUT, and GAME to one of ${Object.keys(ENGINES).join(", ")}`);
const folder = process.env.FOLDER ?? engine.folder;
const frames = FRAMES.split(",").map(Number);

type Entry = { name: string; path: string; size: number };
async function pictures(): Promise<Entry[]> {
    const { named } = await harness().fsList(folder).run() as { named: { fsList?: Entry[] } };
    return (named.fsList ?? []).filter(({ name }) => /\.tga$/i.test(name)).sort((a, b) => a.name.localeCompare(b.name));
}

const args = [ARGS, engine.start(MAP), ...frames.flatMap(count => [`+${engine.wait(count)}`, "+screenshot"]), engine.end && `+${engine.end}`].filter(Boolean).join(" ");
await harness().openWgb(/^(https?:|\/)/.test(WGB) ? WGB : `/__wgb/?path=${encodeURIComponent(WGB)}`, { args }).run();
const old = new Set((await pictures()).map(({ name }) => name));

let taken: Entry[] = [];
for (const deadline = Date.now() + 180_000; taken.length < frames.length;) {
    if (Date.now() > deadline) throw new Error(`${taken.length} of ${frames.length} pictures in ${folder} after three minutes`);
    await harness().sleep(1000).run();
    taken = (await pictures()).filter(({ name, size }) => size > 0 && !old.has(name));
}

mkdirSync(OUT, { recursive: true });
for (const [i, { path, size }] of taken.entries()) {
    const { named } = await harness().fsRead(path, { maxBytes: size }).run() as { named: { fsRead?: { content: string; read: number } } };
    if (named.fsRead?.read !== size) throw new Error(`${path}: read ${named.fsRead?.read} of ${size} bytes`);
    const file = join(OUT, `${NAME}-${GAME}-${MAP}-${i}.tga`);
    writeFileSync(file, Buffer.from(named.fsRead.content, "base64"));
    console.log(file);
}