/**
 * MCI devices that play a sound file through the host: `waveaudio`, and `mpegvideo` (DirectShow
 * behind MCI) for a file without a picture.
 */
import { BufferSource } from "@bottleship/formats/unpack/source";
import { probeAudio } from "@bottleship/formats/audio";
import { EncodedAudioSession, describeEncodedAudio, expandCompressedWave } from "../core/audio/encoded-audio-session";
import {
    MCI_CUE, MCI_DEVTYPE_WAVEFORM_AUDIO, MCI_DGV_FULL_VOLUME, MCI_DGV_PLAY_REPEAT, MCI_DGV_SETAUDIO_ITEM,
    MCI_DGV_SETAUDIO_LEFT, MCI_DGV_SETAUDIO_RIGHT, MCI_DGV_SETAUDIO_VALUE, MCI_DGV_SETAUDIO_VOLUME, MCI_DGV_SET_SEEK_EXACTLY,
    MCI_DGV_SET_SPEED, MCI_DGV_STATUS_AUDIO, MCI_DGV_STATUS_LEFT, MCI_DGV_STATUS_RIGHT, MCI_DGV_STATUS_SPEED,
    MCI_DGV_STATUS_VIDEO, MCI_DGV_STATUS_VOLUME, MCI_DGV_WINDOW_HWND, MCI_FORMAT_BYTES, MCI_FORMAT_MILLISECONDS,
    MCI_FORMAT_SAMPLES, MCI_GETDEVCAPS_CAN_PLAY, MCI_GETDEVCAPS_CAN_RECORD, MCI_GETDEVCAPS_CAN_SAVE,
    MCI_GETDEVCAPS_COMPOUND_DEVICE, MCI_GETDEVCAPS_HAS_AUDIO, MCI_GETDEVCAPS_USES_FILES, MCI_INFO, MCI_INFO_FILE,
    MCI_INFO_PRODUCT, MCI_NOTIFY, MCI_NOTIFY_FAILURE, MCI_NOTIFY_SUCCESSFUL, MCI_PAUSE, MCI_PLAY, MCI_PUT, MCI_RECORD, MCI_RESUME, MCI_SAVE,
    MCI_SEEK, MCI_SET, MCI_SETAUDIO, MCI_SET_AUDIO, MCI_SET_DOOR_CLOSED, MCI_SET_DOOR_OPEN, MCI_SET_OFF, MCI_SET_ON, MCI_SET_SWITCHES,
    MCI_SET_TIME_FORMAT, MCI_SET_VIDEO, MCI_STATUS, MCI_STOP, MCI_TEST, MCI_WAIT, MCI_WAVE_INPUT, MCI_WAVE_OUTPUT, MCI_WAVE_SET_DEVICES,
    MCI_WAVE_SET_FORMAT, MCI_WHERE, MCI_WINDOW,
    MCIERR_BAD_TIME_FORMAT, MCIERR_FILE_NOT_SAVED, MCIERR_FLAGS_NOT_COMPATIBLE, MCIERR_INTERNAL, MCIERR_INVALID_FILE,
    MCIERR_MISSING_PARAMETER, MCIERR_NONAPPLICABLE_FUNCTION, MCIERR_NO_WINDOW, MCIERR_OUTOFRANGE, MCIERR_UNSUPPORTED_FUNCTION,
    MCIERR_WAVE_INPUTSUNSUITABLE, MciError, MciFileDriver, capabilityOf, onOff,
    type MciBlock, type MciFile, type MciHost, type MciReply, type MciType,
} from "./winmm-mci-device";

const WAVE_FORMAT_PCM = 1;
const WAVE_MAPPER = 0xffff;
const WAVE_MAPPER_NAME = "Wave Mapper";

const STATUS_FORMAT_TAG = 0x4001;
const STATUS_CHANNELS = 0x4002;
const STATUS_SAMPLES_PER_SECOND = 0x4003;
const STATUS_BYTES_PER_SECOND = 0x4004;
const STATUS_ALIGNMENT = 0x4005;
const STATUS_BITS_PER_SAMPLE = 0x4006;
const STATUS_LEVEL = 0x4007;
const CAPS_INPUTS = 0x4001;
const CAPS_OUTPUTS = 0x4002;

/** The host session behind both types, with its position in the units of the time format. */
export abstract class MciSoundDriver extends MciFileDriver {
    protected readonly session = new EncodedAudioSession();
    private to: number | null = null;
    private repeat = false;
    /** The host still has the source that pause() stopped. */
    private held = false;

    constructor(host: MciHost, file: MciFile | null) {
        super(host, file, MCI_FORMAT_MILLISECONDS);
        if (!file) return;
        const playable = expandCompressedWave(file.bytes);
        const info = describeEncodedAudio(playable);
        if (!info) throw new MciError(MCIERR_INVALID_FILE);
        this.session.open(playable, info, { api: "MCI", name: file.name });
    }

    protected abstract unitsPerSecond(): number;

    protected length(): number {
        return Math.round(this.session.duration * this.unitsPerSecond());
    }

    protected position(): number {
        return Math.round(this.session.position * this.unitsPerSecond());
    }

    close(): void {
        this.mode = "stopped";
        this.session.close();
    }

    protected start(from: number | null, to: number | null, repeat: boolean): void {
        if (from === null && to === this.to && repeat === this.repeat && (this.held || this.mode === "playing")) return this.resume();
        const units = this.unitsPerSecond(), length = this.length();
        this.stop();
        if (from !== null) this.session.seek(from / units);
        this.to = to;
        this.repeat = repeat;
        // PLAY starts at the current position, which after a natural end is the end: nothing is
        // left to play and the command completes at once.
        if (!this.session.bytes || (length > 0 && (from ?? this.position()) >= (to ?? length))) {
            this.host.ended(MCI_NOTIFY_SUCCESSFUL);
            return;
        }
        this.mode = "playing";
        this.session.play({
            stream: true,
            end: to !== null && to !== length ? to / units : undefined,
            loopFrom: repeat ? (from ?? 0) / units : undefined,
        });
    }

    protected seek(flags: number, block: MciBlock): void {
        const to = this.seekTarget(flags, block);
        this.stop();
        this.session.seek(to / this.unitsPerSecond());
    }

    protected stop(): void {
        this.session.stop(false);
        this.held = false;
        this.mode = "stopped";
    }

    protected pause(): void {
        this.held = this.session.pause() || this.held;
        this.mode = "paused";
    }

    protected resume(): void {
        if (this.mode === "playing") return;
        if (!this.held) return this.start(null, this.to, this.repeat);
        this.held = false;
        this.mode = "playing";
        this.session.play();
    }

    protected info(flags: number, texts: Readonly<Record<number, string>>): MciReply {
        const asked = Object.keys(texts).map(Number).filter(bit => flags & bit);
        if (asked.length === 0) throw new MciError(MCIERR_MISSING_PARAMETER);
        if (asked.length > 1) throw new MciError(MCIERR_FLAGS_NOT_COMPATIBLE);
        return { text: texts[asked[0]] };
    }

    handleAudioStarted(id: number): void {
        this.session.handleStarted(id);
    }

    handleAudioPosition(id: number, frames: number): void {
        this.session.handlePosition(id, frames);
    }

    handleAudioEnded(id: number): boolean {
        if (!this.session.handleEnded(id)) return false;
        this.mode = "stopped";
        this.host.ended(MCI_NOTIFY_SUCCESSFUL);
        return true;
    }

    handleAudioError(id: number): boolean {
        if (!this.session.handleError(id)) return false;
        this.mode = "stopped";
        this.host.ended(MCI_NOTIFY_FAILURE);
        return true;
    }
}

interface WaveFormat {
    tag: number;
    channels: number;
    rate: number;
    bits: number;
    align: number;
    bytesPerSecond: number;
}

class WaveAudio extends MciSoundDriver {
    private readonly wave: WaveFormat = { tag: WAVE_FORMAT_PCM, channels: 1, rate: 11025, bits: 8, align: 1, bytesPerSecond: 11025 };

    constructor(host: MciHost, file: MciFile | null) {
        super(host, file);
        if (!file) return;
        const probe = probeAudio(new BufferSource(file.bytes));
        if (probe?.format !== "wav") throw new MciError(MCIERR_INVALID_FILE);
        const pcm = probe.formatTag === WAVE_FORMAT_PCM || probe.durationMs <= 0;
        this.wave = {
            tag: probe.formatTag, channels: probe.channels, rate: probe.sampleRate, bits: probe.bitsPerSample, align: probe.blockAlign,
            bytesPerSecond: pcm ? probe.sampleRate * probe.blockAlign : Math.round((probe.dataEnd - probe.dataStart) * 1000 / probe.durationMs),
        };
    }

    protected unitsPerSecond(): number {
        return this.format === MCI_FORMAT_BYTES ? this.wave.bytesPerSecond : this.format === MCI_FORMAT_SAMPLES ? this.wave.rate : 1000;
    }

    command(message: number, flags: number, block: MciBlock): MciReply | void {
        switch (message) {
            case MCI_PLAY: {
                const { from, to } = this.range(flags, block);
                if (to !== null && (from ?? this.position()) > to) throw new MciError(MCIERR_OUTOFRANGE);
                return this.start(from, to, false);
            }
            case MCI_SEEK: return this.seek(flags, block);
            case MCI_STOP: return this.stop();
            case MCI_PAUSE:
            case MCI_RESUME:
                if (!this.hasPlay) throw new MciError(MCIERR_NONAPPLICABLE_FUNCTION);
                return message === MCI_PAUSE ? this.pause() : this.resume();
            case MCI_STATUS: return this.status(flags, block);
            case MCI_INFO: return this.info(flags, {
                [MCI_INFO_PRODUCT]: WAVE_AUDIO_TYPE.product, [MCI_INFO_FILE]: this.file?.path ?? "",
                [MCI_WAVE_INPUT]: WAVE_MAPPER_NAME, [MCI_WAVE_OUTPUT]: WAVE_MAPPER_NAME,
            });
            case MCI_SET: return this.set(flags, block);
            case MCI_CUE:
                if (flags & MCI_WAVE_INPUT) throw new MciError(MCIERR_WAVE_INPUTSUNSUITABLE);
                return;
            case MCI_RECORD: throw new MciError(MCIERR_WAVE_INPUTSUNSUITABLE);
            // Nothing can be recorded, so the only file to save is the one that is there.
            case MCI_SAVE:
                if (!this.file || flags & 0x100) throw new MciError(MCIERR_FILE_NOT_SAVED);
                return;
            default: throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        }
    }

    private set(flags: number, block: MciBlock): void {
        if (flags & MCI_SET_SWITCHES) throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        if (flags & MCI_WAVE_SET_FORMAT && this.file) throw new MciError(MCIERR_NONAPPLICABLE_FUNCTION);
        if (flags & MCI_SET_TIME_FORMAT) {
            const format = block.read(0);
            if (format !== MCI_FORMAT_MILLISECONDS && format !== MCI_FORMAT_BYTES && format !== MCI_FORMAT_SAMPLES) {
                throw new MciError(MCIERR_BAD_TIME_FORMAT);
            }
            this.format = format;
        } else if (!(flags & (MCI_WAVE_SET_FORMAT | MCI_WAVE_SET_DEVICES))) {
            throw new MciError(MCIERR_MISSING_PARAMETER);
        }
    }

    protected statusItem(item: number): MciReply | null {
        switch (item) {
            case STATUS_FORMAT_TAG: return { value: this.wave.tag, text: this.wave.tag === WAVE_FORMAT_PCM ? "pcm" : undefined };
            case STATUS_CHANNELS: return { value: this.wave.channels };
            case STATUS_SAMPLES_PER_SECOND: return { value: this.wave.rate };
            case STATUS_BYTES_PER_SECOND: return { value: this.wave.bytesPerSecond };
            case STATUS_ALIGNMENT: return { value: this.wave.align };
            case STATUS_BITS_PER_SAMPLE: return { value: this.wave.bits };
            case STATUS_LEVEL: return { value: 0 };
            case MCI_WAVE_INPUT:
            case MCI_WAVE_OUTPUT: return { value: WAVE_MAPPER, text: "mapper" };
            default: return null;
        }
    }
}

export const WAVE_AUDIO_TYPE: MciType = {
    name: "WaveAudio",
    id: MCI_DEVTYPE_WAVEFORM_AUDIO,
    product: "Sound",
    shareable: false,
    capability(item) {
        if (item === CAPS_INPUTS || item === CAPS_OUTPUTS) return { value: 1 };
        return capabilityOf({ id: this.id, typeName: "waveaudio" }, {
            [MCI_GETDEVCAPS_CAN_RECORD]: true, [MCI_GETDEVCAPS_HAS_AUDIO]: true, [MCI_GETDEVCAPS_USES_FILES]: true,
            [MCI_GETDEVCAPS_COMPOUND_DEVICE]: true, [MCI_GETDEVCAPS_CAN_PLAY]: true, [MCI_GETDEVCAPS_CAN_SAVE]: true,
        }, item);
    },
    open: (file, host) => new WaveAudio(host, file),
};

function centibels(gain: number): number {
    return gain <= 0 ? -10000 : Math.max(-10000, Math.round(2000 * Math.log10(gain)));
}

/** Level of each side, 0..MCI_DGV_FULL_VOLUME, and which of them sound. */
export class MciVolume {
    private left = MCI_DGV_FULL_VOLUME;
    private right = MCI_DGV_FULL_VOLUME;
    private leftOn = true;
    private rightOn = true;

    /** SETAUDIO, or SET with an audio switch. */
    change(message: number, flags: number, block: MciBlock): void {
        const channel = message === MCI_SET ? block.read(1) : flags & MCI_DGV_SETAUDIO_LEFT ? 1 : flags & MCI_DGV_SETAUDIO_RIGHT ? 2 : 0;
        const left = channel !== 2, right = channel !== 1;
        const on = (flags & MCI_SET_ON) !== 0;
        if (on || flags & MCI_SET_OFF) {
            if (left) this.leftOn = on;
            if (right) this.rightOn = on;
            return;
        }
        if (message === MCI_SET || !(flags & MCI_DGV_SETAUDIO_ITEM) || !(flags & MCI_DGV_SETAUDIO_VALUE)) {
            throw new MciError(MCIERR_MISSING_PARAMETER);
        }
        if (block.read(0) !== MCI_DGV_SETAUDIO_VOLUME) throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        const level = block.read(1);
        if (level > MCI_DGV_FULL_VOLUME) throw new MciError(MCIERR_OUTOFRANGE);
        if (left) this.left = level;
        if (right) this.right = level;
    }

    get on(): boolean {
        return this.leftOn || this.rightOn;
    }

    /** What STATUS gives, 0..MCI_DGV_FULL_VOLUME. */
    level(flags: number): number {
        const left = this.leftOn ? this.left : 0, right = this.rightOn ? this.right : 0;
        return flags & MCI_DGV_STATUS_LEFT ? left : flags & MCI_DGV_STATUS_RIGHT ? right : (left + right) >> 1;
    }

    /** A linear gain 0..1 and a balance -1..1. */
    get output(): { volume: number; pan: number } {
        const left = this.level(MCI_DGV_STATUS_LEFT), right = this.level(MCI_DGV_STATUS_RIGHT), louder = Math.max(left, right);
        return { volume: louder / MCI_DGV_FULL_VOLUME, pan: louder ? (right - left) / louder : 0 };
    }

    /** The same for an audio ring, in hundredths of a decibel. */
    get centibels(): { volume: number; pan: number } {
        const { volume, pan } = this.output;
        const quieter = centibels(1 - Math.abs(pan));
        return { volume: centibels(volume), pan: pan < 0 ? quieter : pan > 0 ? -quieter : 0 };
    }
}

/** A sound file behind `mpegvideo`. */
export class MciMpegSound extends MciSoundDriver {
    private readonly volume = new MciVolume();
    private speed = 1000;
    private picture = true;

    protected unitsPerSecond(): number {
        return 1000;
    }

    command(message: number, flags: number, block: MciBlock): MciReply | void {
        if (flags & MCI_TEST) return;
        switch (message) {
            case MCI_PLAY: {
                const { from, to } = this.range(flags, block);
                return this.start(from, to, (flags & MCI_DGV_PLAY_REPEAT) !== 0);
            }
            case MCI_SEEK: return this.seek(flags, block);
            case MCI_STOP: return this.stop();
            case MCI_PAUSE: return this.pause();
            case MCI_RESUME: return this.resume();
            case MCI_STATUS: return this.status(flags, block);
            case MCI_INFO: return this.info(flags, { [MCI_INFO_PRODUCT]: "DirectShow", [MCI_INFO_FILE]: this.file?.name ?? "" });
            case MCI_CUE: return;
            case MCI_SET: return this.set(flags, block);
            case MCI_SETAUDIO:
                this.volume.change(message, flags, block);
                return this.session.update(this.volume.output);
            case MCI_PUT:
            case MCI_WHERE: throw new MciError(flags & ~(MCI_NOTIFY | MCI_WAIT) ? MCIERR_NO_WINDOW : MCIERR_MISSING_PARAMETER);
            case MCI_WINDOW:
                if (flags & MCI_DGV_WINDOW_HWND && block.read(0)) throw new MciError(MCIERR_INTERNAL);
                return;
            default: throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        }
    }

    private set(flags: number, block: MciBlock): void {
        const known = MCI_SET_TIME_FORMAT | MCI_SET_AUDIO | MCI_SET_VIDEO | MCI_DGV_SET_SPEED | MCI_DGV_SET_SEEK_EXACTLY;
        if (!(flags & known) || flags & (MCI_SET_DOOR_OPEN | MCI_SET_DOOR_CLOSED)) throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        if (flags & MCI_SET_TIME_FORMAT && block.read(0) !== MCI_FORMAT_MILLISECONDS) throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        if (flags & MCI_SET_AUDIO) {
            this.volume.change(MCI_SET, flags, block);
            this.session.update(this.volume.output);
        }
        if (flags & MCI_SET_VIDEO) this.picture = !(flags & MCI_SET_OFF);
        const speed = flags & MCI_DGV_SET_SPEED ? block.read(3) : 0;
        if (speed > 0) {
            this.speed = speed;
            this.session.update({ rate: speed / 1000 });
        }
    }

    protected statusItem(item: number, flags: number): MciReply | null {
        switch (item) {
            case MCI_DGV_STATUS_VOLUME: return { value: this.volume.level(flags) };
            case MCI_DGV_STATUS_SPEED: return { value: this.speed };
            case MCI_DGV_STATUS_AUDIO: return onOff(this.volume.on);
            case MCI_DGV_STATUS_VIDEO: return onOff(this.picture);
            default: return null;
        }
    }
}
