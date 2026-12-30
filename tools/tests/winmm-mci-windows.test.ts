/**
 * What winmm.dll of Windows 11 answered to about a thousand commands, against ours. The record
 * (fixtures/mci-windows.txt) has one command a line:
 *
 *   play s notify -> 0 "" | 2 1 | 1 1     error, return string, notifications as "status device"
 *   sleep 300 | 1 1                       notifications that came in this time
 *   status s volume                       ours differs on purpose or by the machine: only run
 *   cmd NAME MESSAGE FLAGS VALUES         mciSendCommand, with the block after it in brackets
 *   opn FLAGS TYPE ELEMENT ALIAS          MCI_OPEN; "-" is a null pointer, '' an empty text
 *   id NAME                               mciGetDeviceID
 *
 * `==` starts a new process and `#` a topic.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { buildPcmWavImage } from "../../packages/formats/src/audio";
import { film, silentMp3, silentTune } from "./helpers/mci-files";
import { MciRig } from "./helpers/mci-rig";

const wave = (seconds: number): Uint8Array => buildPcmWavImage(new Uint8Array(22050 * 2 * seconds), 1, 22050);
const noise = new Uint8Array(4096).fill(0x5a);
const FILES: Record<string, Uint8Array> = {
    "song.mp3": silentMp3(400), "short.wav": wave(1), "long.wav": wave(8), "tune.mid": silentTune(), "smpte.mid": silentTune(0xe728),
    "film.avi": film(16, 8), "big.avi": film(160, 120), "broken.mp3": noise, "broken.wav": noise, "text.txt": new TextEncoder().encode("hello"),
};

const parts = readFileSync(`${import.meta.dir}/fixtures/mci-windows.txt`, "utf8").replaceAll("\r", "").split(/^== /m).slice(1);

async function answer(rig: MciRig, line: string, room: number): Promise<string> {
    const [word, ...rest] = line.split(/\s+/);
    if (word === "sleep") {
        await rig.run(Number(rest[0]));
        return line;
    }
    if (word === "id") return `${line} -> ${rig.idOf(line.slice(3))}`;
    if (word === "opn") {
        const names = rest.slice(1).map(name => /^\d+$/.test(name) ? Number(name) : name === "-" ? 0 : name === "''" ? "" : name);
        const { error, block } = await rig.command(0, 0x803, Number(rest[0]), [0xdead, ...names]);
        return `${line} -> ${error} device ${block[0]}`;
    }
    if (word === "cmd") {
        const [name, message, flags, ...values] = rest;
        const { error, block } = await rig.command(/^\d+$/.test(name) ? Number(name) : name, Number(message), Number(flags),
            values[0] === "null" ? null : values.map(Number));
        return `${line} -> ${error} [${block.join(" ")}]`;
    }
    const { error, value } = await rig.text(line, room);
    return `${line} -> ${error} "${value}"`;
}

describe("MCI answers as Windows does", () => {
    for (const part of parts) {
        const [name, ...lines] = part.trimEnd().split("\n");
        test(name, async () => {
            const rig = new MciRig(FILES);
            const expected: string[] = [], got: string[] = [];
            let room = 256, topic = "";
            try {
                for (const line of lines) {
                    if (line.startsWith("#")) { topic = line; continue; }
                    if (line.startsWith("room ")) { room = Number(line.slice(5)); continue; }
                    const command = line.split(/ -> | \| /)[0];
                    const ours = await answer(rig, command, room);
                    const notes = rig.notes.splice(0).map(([, status, device]) => ` | ${status} ${device}`).join("");
                    if (line.includes("?") || (line === command && !line.startsWith("sleep"))) continue;
                    if (ours + notes === line) continue;
                    expected.push(`${topic}: ${line}`);
                    got.push(`${topic}: ${ours}${notes}`);
                }
            } finally {
                rig.dispose();
            }
            expect(got).toEqual(expected);
        });
    }
});
