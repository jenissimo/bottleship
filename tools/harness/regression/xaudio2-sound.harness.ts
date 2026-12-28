/**
 * XAudio2 2.7 through the whole path: the calls of a program, its voices, the ring mixer and the output of the page.
 *
 * Build the probe first: powershell -File tools/build-xaudio2-probe.ps1
 * The probe writes down what XAudio2 tells it: positions, callbacks, the volume meter. Everything but the times has to be
 * what the same program wrote on Windows with XAudio2_7.dll. That something was heard is the mixer's word: the sound ledger
 * counts what each API put into the mix, behind the voices.
 */
import { resolve } from "node:path";
import { harness } from "../../harness";

const WGB = resolve(process.env.WGB ?? "logs/xaudio2/probe.wgb").replaceAll("\\", "/");
const WINDOWS = `create 0
device 0 1
initialize 0
master 0
submix 0
tone 0 0 0 queued 3 context 1 played 0
tone played 33075 queued 0: S1 E1 S2 E2 S3 E3 
meter peak 25 12 rms 18 9
stream sent 20 ends 20 streamEnds 1 played 0 queued 0
adpcm 0 0 0 played 40000 of 40000: S7 L7 L7 E7 
release 0`;

const opened = await harness().soundLedger("start").openWgb(WGB).run();
if (!opened.ok) throw new Error(JSON.stringify(opened.error));
// The file of an earlier run is still in the storage of the page; this run needs seconds to write its own.
await harness().fsDelete("C:\\Probe\\xaudio2.txt").run();
interface Sound { contextState: string; measuredMs: number; output: { heardMs: number; peakMilli: number }; apis: { api: string; heardMs: number; peakMilli: number }[] }
const listen = async (): Promise<Sound> => (await harness().soundLedger("read").run()).named?.soundLedger as Sound;
const before = { sound: await listen(), at: performance.now() };
let text = "";
for (const end = Date.now() + 60_000; !text && Date.now() < end; await Bun.sleep(500)) {
    const file = (await harness().fsRead("C:\\Probe\\xaudio2.txt").run()).named?.fsRead as { content?: string } | undefined;
    text = Buffer.from(file?.content ?? "", "base64").toString();
}
const sound = await listen(), wall = performance.now() - before.at;
// XAudio2 keeps the time of the sound output, and that of a muted browser falls behind the clock on a busy machine.
const pace = (sound.measuredMs - before.sound.measuredMs) / wall;
await harness().soundLedger("stop").run();
console.log(text || "the probe wrote nothing");
console.log(JSON.stringify(sound, null, 1), `\nthe output runs at ${pace.toFixed(2)} of the clock`);

const problems: string[] = [];
const [said, times = ""] = text.replaceAll("\r", "").split("times\n"), wanted = WINDOWS.split("\n"), got = said!.trimEnd().split("\n");
for (let i = 0; i < Math.max(wanted.length, got.length); i++) if (wanted[i] !== got[i]) problems.push(`Windows: ${wanted[i]}\n   here: ${got[i]}`);
const number = (pattern: RegExp): number => Number(times.match(pattern)?.[1] ?? NaN);
const between = (what: string, value: number, low: number, high: number): void => { if (!(value >= low && value <= high)) problems.push(`${what}: ${value}, not ${low} to ${high}`); };
between("output ms for 1500 ms of tone", number(/tone (\d+) ms/) * pace, 1350, 1750);
between("moves of the tone's position", number(/(\d+) moves/), 60, 200);
between("output ms for 1000 ms of stream", number(/stream (\d+) ms/) * pace, 850, 1300);
between("times the stream ran dry", number(/starved (\d+)/), 0, 0);
const row = sound?.apis.find(a => a.api === "XAudio2");
between("time XAudio2 was heard", row?.heardMs ?? 0, 2400, 4500);
between("peak of XAudio2 in the mix", row?.peakMilli ?? 0, 240, 520);
between("peak of the output", sound?.output.peakMilli ?? 0, 100, 1000);
if (problems.length) throw new Error(problems.join("\n"));
console.log("ok");