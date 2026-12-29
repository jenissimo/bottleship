/**
 * Did a game lose sound? Compares the sound record of a run (src/audio/sound-ledger.ts)
 * with the records of earlier runs of the same game.
 *
 *   bun tools/harness/sound-check.ts <run-dir> <before-dir> [<before-dir> ...]
 *
 * Two runs of one game never reach exactly the same scenes. Several earlier runs settle what
 * is a loss: only what every one of them played is expected again, at the lowest level and
 * the shortest time any of them had. A run that was measured for less time than they were has
 * to play as much less.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { SoundCounts, SoundFailure, SoundRecord } from "../../src/audio/sound-ledger";

/** What a smoke script writes per game, as `<game>.sound.json`. */
export interface SoundRun {
    game: string;
    /** Why the game stopped before the run was over; absent when it did not. */
    ended?: string;
    /** Speed of the audio clock; 1 is real time. */
    audioClock?: number;
    sound: SoundRecord | null;
}

export interface Finding {
    level: "loss" | "note";
    text: string;
}

/** Half the level (-6 dB) or half the time. Different scenes of a game stay within it. */
const MUCH_LESS = 0.5;
/** Shorter sounds are single effects, whose level depends on which one happened to play. */
const STEADY_MS = 3000;
/** Below this the mixer missed so many blocks that heard times say nothing about the game. */
const MIN_AUDIO_CLOCK = 0.75;
/** Below this somebody would hear gaps. */
const STEADY_AUDIO_CLOCK = 0.95;

export function compareSound(before: SoundRun[], after: SoundRun): Finding[] {
    const findings: Finding[] = [];
    const loss = (text: string) => findings.push({ level: "loss", text });
    const note = (text: string) => findings.push({ level: "note", text });

    const earlier = before.flatMap(run => isMeasured(run.sound) && !isSlow(run) ? [run.sound] : []);
    if (earlier.length === 0) return [{ level: "loss", text: "no usable earlier run to compare with" }];
    const now = after.sound;
    if (!isMeasured(now)) return [{ level: "loss", text: `no sound was measured (${after.sound ? `audio context ${after.sound.contextState}` : "no record"})` }];
    const clock = `the audio clock ran at ${Math.round((after.audioClock ?? 1) * 100)}% of real time (a busy PC, or a mixer that is too slow)`;
    if (isSlow(after)) return [{ level: "loss", text: `not comparable: ${clock}` }];
    const known = earlier.map(record => inTheTimeOf(now, record)), isShorter = earlier.some(record => record.measuredMs > now.measuredMs);
    if (known.some(record => record.volume !== now.volume || record.muted !== now.muted)) {
        return [{ level: "loss", text: `not comparable: master volume ${now.volume}${now.muted ? " (muted)" : ""} differs from the earlier run` }];
    }
    if ((after.audioClock ?? 1) < STEADY_AUDIO_CLOCK) note(clock);
    if (after.ended && before.every(run => !run.ended)) loss(`the game stopped early: ${after.ended}`);

    for (const failure of now.failures) {
        const failing = (record: SoundRecord) => namesLike(failure, record.failures);
        const old = failing(now) <= Math.max(...known.map(failing));
        (old ? note : loss)(`${old ? "still fails" : "newly fails"}: ${soundName(failure)} (${failure.reason}${failure.count > 1 ? `, ${failure.count} times` : ""})`);
    }

    if (known.every(record => record.output.heardMs > 0) && now.output.heardMs === 0) {
        loss("the whole game is silent");
    } else {
        lostLevel("the mixed output", known.map(record => record.output), now.output);
    }

    for (const { api } of known[0]!.apis) {
        const rows = known.map(record => record.apis.find(row => row.api === api));
        judge(api, rows, now.apis.find(row => row.api === api), true);
    }
    for (const sound of known[0]!.sounds) {
        if (isTemporary(sound.name)) continue;
        const rows = known.map(record => record.sounds.find(row => sameSound(row, sound)));
        judge(soundName(sound), rows, now.sounds.find(row => sameSound(row, sound)), false);
    }
    for (const sound of now.sounds) {
        if (!isTemporary(sound.name) || !isMute(sound)) continue;
        const mute = (record: SoundRecord) => namesLike(sound, record.sounds.filter(isMute));
        if (mute(now) > Math.max(...known.map(mute))) loss(`${soundName(sound)} started ${sound.starts} times, but nothing was audible`);
    }
    const untagged = now.apis.find(row => row.api === "unknown");
    if (untagged) note(`${untagged.sources} sounds came through no known API`);
    return findings;

    /** `always`: a run that never starts it lost it. A single file may just not have been reached. */
    function judge(what: string, rows: (SoundCounts | undefined)[], row: SoundCounts | undefined, always: boolean): void {
        const heard = rows.filter(r => r !== undefined && r.heard > 0) as SoundCounts[];
        if (heard.length < known.length) return;
        if (!row || row.starts === 0) {
            (always ? loss : note)(`${what} ${always ? "went silent: it" : "was not played: it"} was started ${least(heard, "starts")} times before, never now`);
        } else if (row.heard === 0) {
            loss(`${what} went silent: started ${row.starts} times, but nothing was audible`);
        } else {
            lostLevel(what, heard, row);
        }
    }

    function lostLevel(what: string, rows: Pick<SoundCounts, "heardMs" | "rmsMilli">[], row: Pick<SoundCounts, "heardMs" | "rmsMilli">): void {
        const time = least(rows, "heardMs"), level = least(rows, "rmsMilli");
        if (time < STEADY_MS) return;
        if (row.heardMs < time * MUCH_LESS) loss(`${what} was heard for ${secondsOf(row.heardMs)}, before for ${secondsOf(time)}${isShorter ? " in as much time" : ""}`);
        if (row.heardMs >= STEADY_MS && row.rmsMilli < level * MUCH_LESS) loss(`${what} got quieter: RMS ${row.rmsMilli}, before ${level} (thousandths of full scale)`);
    }
}

function isMeasured(record: SoundRecord | null): record is SoundRecord {
    return record !== null && record.measuredMs > 0;
}

/** What an earlier run would have played had it been as short as `now`. */
function inTheTimeOf(now: SoundRecord, record: SoundRecord): SoundRecord {
    const share = Math.min(1, now.measuredMs / record.measuredMs);
    const shorter = <T extends { heardMs: number }>(row: T): T => ({ ...row, heardMs: row.heardMs * share });
    return { ...record, output: shorter(record.output), apis: record.apis.map(shorter), sounds: record.sounds.map(shorter) };
}

function isSlow(run: SoundRun): boolean {
    return run.audioClock !== undefined && run.audioClock < MIN_AUDIO_CLOCK;
}

function least<K extends string>(rows: Record<K, number>[], key: K): number {
    return Math.min(...rows.map(row => row[key]));
}

function secondsOf(ms: number): string {
    return `${(ms / 1000).toFixed(1)} s`;
}

function isMute(row: SoundCounts): boolean {
    return row.starts > 0 && row.heard === 0;
}

interface Named { api: string; name: string }

function sameSound(a: Named, b: Named): boolean {
    return a.api === b.api && identity(a.name) === identity(b.name);
}

/** Games name one file by several paths, so only its last part counts. */
function identity(name: string): string {
    const file = name.slice(name.lastIndexOf("\\") + 1).toLowerCase();
    return isTemporary(name) ? `temporary ${file.slice(file.lastIndexOf("."))}` : file;
}

/** A game that unpacks its music to the temp folder makes up new names every time. */
function isTemporary(name: string): boolean {
    return /\\te?mp\\/i.test(name);
}

/** How many of `rows` are the same sound; temporary files differ in name, so each counts. */
function namesLike(sound: Named, rows: Named[]): number {
    const like = rows.filter(row => sameSound(row, sound));
    return isTemporary(sound.name) ? new Set(like.map(row => row.name)).size : Math.min(like.length, 1);
}

function soundName(sound: Pick<SoundFailure, "api" | "name">): string {
    return sound.name ? `${sound.api} ${sound.name}` : `${sound.api} (unnamed)`;
}

/** One line per API: what was played, for how long and how loud. */
export function describeSound(record: SoundRecord | null): string[] {
    if (!isMeasured(record)) return ["no sound was measured"];
    const { output } = record;
    return [
        `output: peak ${output.peakMilli}, RMS ${output.rmsMilli}, heard ${secondsOf(output.heardMs)} of ${secondsOf(record.measuredMs)}`,
        ...record.apis.map(row => `${row.api}: ${row.heard} of ${row.starts} starts heard, ${secondsOf(row.heardMs)}, peak ${row.peakMilli}, RMS ${row.rmsMilli}`),
        ...record.failures.map(failure => `failed: ${soundName(failure)} (${failure.reason}, ${failure.count} times)`),
    ];
}

const SUFFIX = ".sound.json";

export function soundFile(dir: string, game: string): string {
    return join(dir, game + SUFFIX);
}

export function readSoundRun(dir: string, game: string): SoundRun | null {
    const file = soundFile(dir, game);
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

/** Prints the verdict on one game; false when it lost sound. */
export function reportSound(after: SoundRun, beforeDirs: string[]): boolean {
    const before = beforeDirs.flatMap(dir => readSoundRun(dir, after.game) ?? []);
    const findings = compareSound(before, after);
    const ok = findings.every(finding => finding.level !== "loss");
    console.log(`${ok ? "OK  " : "LOSS"} ${after.game}`);
    for (const finding of findings) console.log(`     ${finding.level}: ${finding.text}`);
    return ok;
}

if (import.meta.main) {
    const [runDir, ...beforeDirs] = process.argv.slice(2);
    if (!runDir || beforeDirs.length === 0) throw Error("Usage: bun tools/harness/sound-check.ts <run-dir> <before-dir> [<before-dir> ...]");
    const games = readdirSync(runDir).filter(file => file.endsWith(SUFFIX)).map(file => file.slice(0, -SUFFIX.length));
    if (games.length === 0) throw Error(`no *${SUFFIX} in ${runDir}`);
    for (const game of games) if (!reportSound(readSoundRun(runDir, game)!, beforeDirs)) process.exitCode = 1;
}
