/** The MCI device `sequencer`: a Standard MIDI File played through the software synthesizer. */
import { Logger, LogCategory } from "../core/logger";
import { System } from "../core/system";
import { TimeService } from "../runtime/time";
import { gmBankAvailable } from "../core/audio/gm-bank";
import { parseSmfSong, smfMsAt, smfTempoAt, smfTickAt } from "../core/audio/smf-events";
import { SmfPlayer } from "../core/audio/smf-player";
import { MidiSynthOutput } from "./winmm-midi-synth";
import {
    MCI_DEVTYPE_SEQUENCER, MCI_FORMAT_MILLISECONDS, MCI_FORMAT_SMPTE_24, MCI_FORMAT_SMPTE_25, MCI_FORMAT_SMPTE_30,
    MCI_FORMAT_SMPTE_30DROP, MCI_GETDEVCAPS_CAN_PLAY, MCI_GETDEVCAPS_COMPOUND_DEVICE, MCI_GETDEVCAPS_HAS_AUDIO,
    MCI_GETDEVCAPS_USES_FILES, MCI_INFO, MCI_INFO_FILE, MCI_INFO_PRODUCT, MCI_NOTIFY_SUCCESSFUL, MCI_PAUSE, MCI_PLAY, MCI_SEEK,
    MCI_SEQ_FORMAT_SONGPTR, MCI_SEQ_SET_MASTER, MCI_SEQ_SET_OFFSET, MCI_SEQ_SET_PORT, MCI_SEQ_SET_SLAVE, MCI_SEQ_SET_TEMPO,
    MCI_SET, MCI_SET_SWITCHES, MCI_SET_TIME_FORMAT, MCI_STATUS, MCI_STOP,
    MCIERR_BAD_TIME_FORMAT, MCIERR_INVALID_FILE, MCIERR_MISSING_PARAMETER, MCIERR_OUTOFRANGE, MCIERR_SEQ_DIV_INCOMPATIBLE,
    MCIERR_SEQ_NOMIDIPRESENT, MCIERR_UNSUPPORTED_FUNCTION, MciError, MciFileDriver, capabilityOf, packedReply,
    type MciBlock, type MciFile, type MciHost, type MciReply, type MciType,
} from "./winmm-mci-device";

const STATUS_TEMPO = 0x4002;
const STATUS_PORT = 0x4003;
const STATUS_SLAVE = 0x4007;
const STATUS_MASTER = 0x4008;
const STATUS_OFFSET = 0x4009;
const STATUS_DIVISION = 0x400a;

const SEQ_FILE = 0x4002;
const SEQ_NONE = 0xfffd;
const MIDI_MAPPER = 0xffffffff;

/** MCI_SEQ_DIV_PPQN; the SMPTE divisions of 24, 25, 30 with drops and 30 frames follow it. */
const DIVISION_PPQN = 1216;
// @transient(constant table)
const DIVISION_OF_FRAMES: Readonly<Record<number, number>> = { 24: 1, 25: 2, 29: 3, 30: 4 };

// @transient(constant table)
const FRAMES_PER_SECOND: Readonly<Record<number, number>> = {
    [MCI_FORMAT_SMPTE_24]: 24, [MCI_FORMAT_SMPTE_25]: 25, [MCI_FORMAT_SMPTE_30]: 30, [MCI_FORMAT_SMPTE_30DROP]: 30,
};

const now = (): number => TimeService.getInstance().nowMs();

class Sequencer extends MciFileDriver {
    private readonly player: SmfPlayer;
    private readonly output: MidiSynthOutput;
    private readonly untick: () => void;
    /** Beats per minute that SET TEMPO asked for, 0 for those of the file. */
    private tempo = 0;
    /** Milliseconds at which the play ends. */
    private end = 0;
    private port = MIDI_MAPPER;
    private offset = 0;

    constructor(host: MciHost, file: MciFile) {
        const song = parseSmfSong(file.bytes);
        if (!song) throw new MciError(MCIERR_INVALID_FILE);
        super(host, file, song.ticksPerQuarter ? MCI_SEQ_FORMAT_SONGPTR : MCI_FORMAT_MILLISECONDS);
        const { process } = System.getInstance();
        const output = gmBankAvailable() && process ? MidiSynthOutput.acquire(process) : null;
        if (!output) throw new MciError(MCIERR_SEQ_NOMIDIPRESENT);
        this.output = output;
        this.player = new SmfPlayer(song, output.router);
        this.untick = output.addTicker((time) => this.player.tick(time));
        this.player.seek(0);
        Logger.log(LogCategory.SYSTEM,
            `MCI sequencer "${file.path}": ${song.tracks} tracks, ${song.events.length} events, ${song.lengthMs} ms`);
    }

    get hasPlay(): boolean {
        return this.mode === "playing";
    }

    command(message: number, flags: number, block: MciBlock): MciReply | void {
        switch (message) {
            case MCI_PLAY: return this.play(flags, block);
            case MCI_SEEK: {
                const to = this.toMs(this.seekTarget(flags, block));
                this.stop();
                return this.player.seek(to);
            }
            case MCI_STOP: return this.stop();
            case MCI_PAUSE:
                this.player.pause(now());
                this.mode = "paused";
                return;
            case MCI_STATUS: return this.status(flags, block);
            case MCI_INFO:
                if (flags & MCI_INFO_FILE) return { text: this.file!.path };
                if (flags & MCI_INFO_PRODUCT) return { text: SEQUENCER_TYPE.product };
                throw new MciError(MCIERR_MISSING_PARAMETER);
            case MCI_SET: return this.set(flags, block);
            default: throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        }
    }

    close(): void {
        this.stop();
        this.untick();
        this.output.release();
    }

    private stop(): void {
        this.player.stop(now());
        this.mode = "stopped";
    }

    private play(flags: number, block: MciBlock): void {
        const { from, to } = this.range(flags, block);
        const { lengthMs } = this.player.song;
        const start = from === null ? this.player.positionAt(now()) : this.toMs(from), end = to === null ? lengthMs : this.toMs(to);
        if (to !== null && start > end) throw new MciError(MCIERR_OUTOFRANGE);
        if (this.mode === "playing" && from === null && end === this.end) return;
        this.end = end;
        this.player.pause(now());
        if (from !== null) this.player.seek(start);
        if (start >= end) {
            this.mode = "stopped";
            this.host.ended(MCI_NOTIFY_SUCCESSFUL);
            return;
        }
        this.mode = "playing";
        this.player.play(now(), end, () => {
            this.mode = "stopped";
            this.host.ended(MCI_NOTIFY_SUCCESSFUL);
        });
    }

    // ---- time ----

    /** A song pointer counts sixteenth notes. */
    private get ticksPerPointer(): number {
        return this.player.song.ticksPerQuarter / 4;
    }

    private toMs(value: number): number {
        const { song } = this.player;
        // The end is seldom a whole unit.
        if (value === this.length()) return song.lengthMs;
        if (this.format === MCI_FORMAT_MILLISECONDS) return value;
        if (this.format === MCI_SEQ_FORMAT_SONGPTR) return smfMsAt(song, value * this.ticksPerPointer);
        const [hours, minutes, seconds, frames] = [0, 8, 16, 24].map(shift => (value >>> shift) & 0xff);
        return ((hours * 60 + minutes) * 60 + seconds) * 1000 + (frames * 1000) / FRAMES_PER_SECOND[this.format];
    }

    private fromMs(ms: number): number {
        if (this.format === MCI_FORMAT_MILLISECONDS) return Math.floor(ms);
        if (this.format === MCI_SEQ_FORMAT_SONGPTR) return Math.floor(smfTickAt(this.player.song, ms) / this.ticksPerPointer);
        const seconds = Math.floor(ms / 1000), rate = FRAMES_PER_SECOND[this.format];
        const frames = Math.floor(((ms - seconds * 1000) * rate) / 1000 + 1e-6);
        return ((Math.floor(seconds / 3600) & 0xff) | (Math.floor(seconds / 60) % 60) << 8 | (seconds % 60) << 16 | frames << 24) >>> 0;
    }

    protected length(): number {
        return this.fromMs(this.player.song.lengthMs);
    }

    protected position(): number {
        return this.fromMs(this.player.positionAt(now()));
    }

    protected time(value: number): MciReply {
        return FRAMES_PER_SECOND[this.format] ? packedReply(value, 4) : { value };
    }

    /** The first field of an SMPTE time is in the lowest byte, so two of them do not compare as numbers. */
    protected isBeyondEnd(value: number): boolean {
        return FRAMES_PER_SECOND[this.format] ? this.toMs(value) > this.player.song.lengthMs : super.isBeyondEnd(value);
    }

    // ---- settings ----

    private set(flags: number, block: MciBlock): void {
        if (flags & MCI_SET_SWITCHES) throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        const known = MCI_SET_TIME_FORMAT | MCI_SEQ_SET_TEMPO | MCI_SEQ_SET_PORT | MCI_SEQ_SET_SLAVE | MCI_SEQ_SET_MASTER | MCI_SEQ_SET_OFFSET;
        if (!(flags & known)) throw new MciError(MCIERR_MISSING_PARAMETER);
        if (flags & MCI_SET_TIME_FORMAT) {
            const format = block.read(0);
            if (format === MCI_SEQ_FORMAT_SONGPTR) {
                if (!this.player.song.ticksPerQuarter) throw new MciError(MCIERR_SEQ_DIV_INCOMPATIBLE);
            } else if (format !== MCI_FORMAT_MILLISECONDS && !FRAMES_PER_SECOND[format]) {
                throw new MciError(MCIERR_BAD_TIME_FORMAT);
            }
            this.format = format;
        }
        if (flags & MCI_SEQ_SET_TEMPO) {
            const tempo = block.read(2);
            if (!tempo) throw new MciError(MCIERR_OUTOFRANGE);
            this.player.setRate(now(), tempo / this.fileTempo());
            this.tempo = tempo;
        }
        if (flags & MCI_SEQ_SET_PORT) this.port = block.read(3);
        // The song is its own clock and drives nobody: MCISEQ has no other synchronization either.
        if (flags & MCI_SEQ_SET_SLAVE && block.read(4) !== SEQ_FILE && block.read(4) !== SEQ_NONE) throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        if (flags & MCI_SEQ_SET_MASTER && block.read(5) !== SEQ_NONE) throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        if (flags & MCI_SEQ_SET_OFFSET) this.offset = block.read(6);
    }

    /** Beats per minute of the file where it stands. */
    private fileTempo(): number {
        return 60_000_000 / smfTempoAt(this.player.song, "ms", this.player.positionAt(now())).usPerQuarter;
    }

    protected statusItem(item: number): MciReply | null {
        const { song } = this.player;
        switch (item) {
            case STATUS_TEMPO: return { value: song.ticksPerQuarter ? this.tempo || Math.round(this.fileTempo()) : 0 };
            case STATUS_PORT: return { value: this.port, text: this.port === MIDI_MAPPER ? "mapper" : this.port === SEQ_NONE ? "none" : undefined };
            case STATUS_SLAVE: return { value: SEQ_FILE, text: "file" };
            case STATUS_MASTER: return { value: SEQ_NONE, text: "none" };
            case STATUS_OFFSET: return packedReply(this.offset, 4);
            case STATUS_DIVISION: return song.ticksPerQuarter
                ? { value: DIVISION_PPQN, text: "PPQN" }
                : { value: DIVISION_PPQN + (DIVISION_OF_FRAMES[song.framesPerSecond] ?? 4), text: `SMPTE ${song.framesPerSecond}` };
            default: return null;
        }
    }
}

export const SEQUENCER_TYPE: MciType = {
    name: "Sequencer",
    id: MCI_DEVTYPE_SEQUENCER,
    product: "MIDI Sequencer",
    shareable: false,
    capability(item) {
        return capabilityOf({ id: this.id, typeName: "sequencer" }, {
            [MCI_GETDEVCAPS_HAS_AUDIO]: true, [MCI_GETDEVCAPS_USES_FILES]: true, [MCI_GETDEVCAPS_COMPOUND_DEVICE]: true,
            [MCI_GETDEVCAPS_CAN_PLAY]: true,
        }, item);
    },
    open(file, host) {
        if (!file) throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        return new Sequencer(host, file);
    },
};
