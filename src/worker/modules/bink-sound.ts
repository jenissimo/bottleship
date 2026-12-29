/**
 * The sound of a Bink movie: which tracks play, and what BinkSetVolume, BinkSetPan and
 * BinkSetSoundOnOff make of them. Every track plays from a ring of its own, as the library gives
 * each one a DirectSound buffer, and the mixer adds them up. The numbers are those that
 * binkw32.dll hands to DirectSound.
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

export interface BinkTrackSound {
    id: number;
    volume: number;
    pan: number;
    /** Control block of the ring; null when the track cannot be decoded. */
    control: Int32Array | null;
}

export interface BinkSound {
    on: boolean;
    /** The tracks that play; none when the movie has none, or was opened without one. */
    tracks: BinkTrackSound[];
}

export function newBinkSound(ids: readonly number[]): BinkSound {
    return { on: true, tracks: ids.map(id => ({ id, volume: FULL_VOLUME, pan: PAN_RANGE / 2, control: null })) };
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

/** Hand the state to the rings that the movie plays from. */
export function applyBinkSound(sound: BinkSound): void {
    for (const { control, volume, pan } of sound.tracks) {
        if (!control) continue;
        Atomics.store(control, CTRL_VOLUME, sound.on ? binkVolumeCentibels(volume) : SILENT);
        Atomics.store(control, CTRL_PAN, binkPanCentibels(pan));
    }
}

/** BinkSetVolume and BinkSetPan. A null `id` is for all tracks: the calls up to 1.1 do not say which. */
export function changeBinkTracks(sound: BinkSound, id: number | null, change: Partial<Pick<BinkTrackSound, "volume" | "pan">>): void {
    for (const track of sound.tracks) if (id === null || track.id === id) Object.assign(track, change);
    applyBinkSound(sound);
}

/**
 * The tracks BinkOpen plays, out of those the file has: with the flag the selected ones, else the
 * first. The library opens a track that is named twice twice, but its data goes to the first.
 */
export function chooseBinkTracks(inFile: readonly number[], openFlags: number, selected: readonly number[]): number[] {
    if (!(openFlags & BINK_OPEN_SOUND_TRACK)) return inFile.slice(0, 1);
    return [...new Set(selected)].filter(id => inFile.includes(id));
}
