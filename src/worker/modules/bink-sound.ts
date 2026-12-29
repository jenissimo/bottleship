/**
 * The sound of a Bink movie: which track plays, and what BinkSetVolume, BinkSetPan and
 * BinkSetSoundOnOff make of it. The numbers are those binkw32.dll hands to DirectSound.
 */
import { CTRL_PAN, CTRL_VOLUME } from "../../audio/audio-ring-buffer";
import { BINK_OPEN_SOUND_TRACK } from "./bink-header";

const SILENT = -10000;
const FULL_VOLUME = 0x7fff;
const PAN_RANGE = 0x10000;
/** Steps of the library's table of centibels. */
const STEPS = 127;
/** The library takes a smaller difference between the speakers for none. */
const SMALLEST_PAN = 25;

export interface BinkSound {
    /** The ID of the track that plays; null when the movie has none, or was opened without one. */
    track: number | null;
    on: boolean;
    volume: number;
    pan: number;
}

export function newBinkSound(track: number | null): BinkSound {
    return { track, on: true, volume: FULL_VOLUME, pan: PAN_RANGE / 2 };
}

function stepCentibels(step: number): number {
    return step <= 0 ? SILENT : Math.round(2000 * Math.log10(step / STEPS));
}

/** 0 is silent and 32767 full; the library has nothing louder. */
export function binkVolumeCentibels(volume: number): number {
    const level = Math.max(0, Math.min(FULL_VOLUME, volume));
    return stepCentibels(Math.trunc(level * STEPS / FULL_VOLUME));
}

/** 0 is the left speaker, 65536 the right one. The result is negative for the left. */
export function binkPanCentibels(pan: number): number {
    const position = Math.max(0, Math.min(PAN_RANGE, pan));
    const step = Math.trunc((position * STEPS + PAN_RANGE / 2) / PAN_RANGE), middle = (STEPS + 1) / 2;
    if (step === middle) return 0;
    const centibels = step < middle ? stepCentibels(2 * step) : -stepCentibels(2 * (STEPS - step));
    return Math.abs(centibels) < SMALLEST_PAN ? 0 : centibels;
}

/** Hand the state to the ring that the movie plays from. */
export function applyBinkSound(control: Int32Array, sound: BinkSound): void {
    Atomics.store(control, CTRL_VOLUME, sound.on && sound.track !== null ? binkVolumeCentibels(sound.volume) : SILENT);
    Atomics.store(control, CTRL_PAN, binkPanCentibels(sound.pan));
}

/** The tracks BinkOpen plays, out of those the file has: with the flag the selected ones, else the first. */
export function chooseBinkTracks(inFile: readonly number[], openFlags: number, selected: readonly number[]): number[] {
    if (!(openFlags & BINK_OPEN_SOUND_TRACK)) return inFile.slice(0, 1);
    return selected.filter(id => inFile.includes(id));
}
