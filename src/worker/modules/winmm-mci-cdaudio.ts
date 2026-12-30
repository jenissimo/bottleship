/** The MCI device `cdaudio`: the shared virtual CD drive with MCI's time formats. */
import { Logger, LogCategory } from "../core/logger";
import { virtualCd, CD_FRAMES_PER_SECOND, type CdStopReason, type CdTrack } from "../core/audio/virtual-cd";
import {
    MCI_DEVTYPE_CD_AUDIO, MCI_FORMAT_MILLISECONDS, MCI_FORMAT_MSF, MCI_FORMAT_TMSF, MCI_FROM, MCI_GETDEVCAPS_CAN_EJECT,
    MCI_GETDEVCAPS_CAN_PLAY, MCI_GETDEVCAPS_HAS_AUDIO, MCI_INFO, MCI_INFO_PRODUCT, MCI_NOTIFY_ABORTED, MCI_NOTIFY_SUCCESSFUL,
    MCI_NOTIFY_SUPERSEDED, MCI_PAUSE, MCI_PLAY, MCI_RESUME, MCI_SEEK, MCI_SEEK_TO_END, MCI_SEEK_TO_START, MCI_SET, MCI_SET_AUDIO,
    MCI_SET_DOOR_CLOSED, MCI_SET_DOOR_OPEN, MCI_SET_TIME_FORMAT, MCI_SET_VIDEO, MCI_STATUS, MCI_STATUS_CURRENT_TRACK,
    MCI_STATUS_ITEM, MCI_STATUS_LENGTH, MCI_STATUS_MEDIA_PRESENT, MCI_STATUS_MODE, MCI_STATUS_NUMBER_OF_TRACKS,
    MCI_STATUS_POSITION, MCI_STATUS_READY, MCI_STATUS_START, MCI_STATUS_TIME_FORMAT, MCI_STOP, MCI_TO, MCI_TRACK,
    MCIERR_BAD_TIME_FORMAT, MCIERR_FLAGS_NOT_COMPATIBLE, MCIERR_HARDWARE, MCIERR_MISSING_PARAMETER, MCIERR_OUTOFRANGE,
    MCIERR_UNSUPPORTED_FUNCTION, MciError, capabilityOf, formatReply, modeReply, packedReply, yes,
    type MciBlock, type MciDriver, type MciHost, type MciMode, type MciReply, type MciType,
} from "./winmm-mci-device";

const STATUS_TYPE_TRACK = 0x4001;
// Programs compare the type of a track with these: Quake II plays no track that is not "audio".
const TRACK_AUDIO = 1088;
const TRACK_OTHER = 1089;

/** Minute in byte 0, second in byte 1, frame in byte 2. */
function msToMsf(ms: number): number {
    const total = Math.max(0, Math.round((ms * CD_FRAMES_PER_SECOND) / 1000));
    const seconds = Math.floor(total / CD_FRAMES_PER_SECOND);
    return Math.min(0xff, Math.floor(seconds / 60)) | (seconds % 60) << 8 | (total % CD_FRAMES_PER_SECOND) << 16;
}

function msfToMs(msf: number): number {
    return (msf & 0xff) * 60000 + ((msf >>> 8) & 0xff) * 1000 + Math.round((((msf >>> 16) & 0xff) * 1000) / CD_FRAMES_PER_SECOND);
}

class CdAudio implements MciDriver {
    private format = MCI_FORMAT_MSF;
    /** The drive's name for the running play, 0 when there is none of this device. */
    private token = 0;
    private readonly onCompletion = (token: number, reason: CdStopReason): void => {
        if (!this.token || token !== this.token) return;
        this.token = 0;
        this.host.ended(reason === "finished" ? MCI_NOTIFY_SUCCESSFUL : reason === "superseded" ? MCI_NOTIFY_SUPERSEDED : MCI_NOTIFY_ABORTED);
    };

    constructor(private readonly host: MciHost) {
        const cd = virtualCd();
        cd.addCompletionListener(this.onCompletion);
        cd.ensureDisc();
        Logger.log(LogCategory.SYSTEM, `MCI cdaudio: ${cd.numberOfTracks()} tracks, ${cd.discLengthMs() | 0} ms`);
    }

    get mode(): MciMode {
        const mode = virtualCd().getMode();
        return mode === "notReady" ? "open" : mode;
    }

    get hasPlay(): boolean {
        return this.token !== 0;
    }

    close(): void {
        // Another device or module may be playing the disc.
        if (this.token) this.stop();
        virtualCd().removeCompletionListener(this.onCompletion);
    }

    command(message: number, flags: number, block: MciBlock): MciReply | void {
        const cd = virtualCd();
        switch (message) {
            case MCI_SET: return this.set(flags, block);
            case MCI_STATUS: return this.status(flags, block);
            case MCI_INFO:
                if (flags & MCI_INFO_PRODUCT) return { text: CD_AUDIO_TYPE.product };
                // Neither the serial number nor the UPC of a disc is known.
                throw new MciError(flags & 0xc00 ? MCIERR_HARDWARE : MCIERR_MISSING_PARAMETER);
            case MCI_PLAY: case MCI_SEEK: case MCI_STOP: case MCI_PAUSE: case MCI_RESUME: break;
            default: throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        }
        if (!cd.hasMedia()) throw new MciError(MCIERR_HARDWARE);
        switch (message) {
            case MCI_PLAY: {
                const from = flags & MCI_FROM ? this.toMs(block.read(0)) : cd.positionMs();
                const to = flags & MCI_TO ? this.toMs(block.read(1)) : 0;
                // Another module may have reset the drive and its listeners with it.
                cd.addCompletionListener(this.onCompletion);
                const old = this.token;
                this.token = 0;
                const token = cd.play(from, to);
                if (!token) {
                    this.token = old;
                    throw new MciError(MCIERR_OUTOFRANGE);
                }
                this.token = token;
                return;
            }
            case MCI_SEEK: {
                const target = flags & (MCI_SEEK_TO_START | MCI_SEEK_TO_END | MCI_TO);
                if (!target) throw new MciError(MCIERR_MISSING_PARAMETER);
                if (target & (target - 1)) throw new MciError(MCIERR_FLAGS_NOT_COMPATIBLE);
                const to = target === MCI_SEEK_TO_START ? 0 : target === MCI_SEEK_TO_END ? cd.discLengthMs() : this.toMs(block.read(0));
                this.stop();
                return cd.seek(to);
            }
            case MCI_STOP: return this.stop();
            case MCI_PAUSE: return cd.pause();
            case MCI_RESUME: return cd.resume();
        }
    }

    private stop(): void {
        this.token = 0;
        virtualCd().stop();
    }

    private set(flags: number, block: MciBlock): void {
        const known = MCI_SET_TIME_FORMAT | MCI_SET_AUDIO | MCI_SET_VIDEO | MCI_SET_DOOR_OPEN | MCI_SET_DOOR_CLOSED;
        if (!(flags & known)) throw new MciError(MCIERR_MISSING_PARAMETER);
        if (flags & MCI_SET_TIME_FORMAT) {
            const format = block.read(0);
            if (format !== MCI_FORMAT_MILLISECONDS && format !== MCI_FORMAT_MSF && format !== MCI_FORMAT_TMSF) {
                throw new MciError(MCIERR_BAD_TIME_FORMAT);
            }
            this.format = format;
        }
        // The drive has no door and no line to the sound card, but a play ends with the disc out.
        if (flags & MCI_SET_DOOR_OPEN) this.stop();
    }

    // ---- time ----

    /** A position of the disc; in TMSF it is one within a track. */
    private toMs(value: number): number {
        if (this.format === MCI_FORMAT_MSF) return msfToMs(value);
        if (this.format === MCI_FORMAT_TMSF) return (virtualCd().track(value & 0xff)?.startMs ?? 0) + msfToMs(value >>> 8);
        return value;
    }

    private positionReply(ms: number): MciReply {
        if (this.format === MCI_FORMAT_MSF) return packedReply(msToMsf(ms), 3);
        if (this.format !== MCI_FORMAT_TMSF) return { value: ms >>> 0 };
        const track = virtualCd().trackAt(ms);
        return packedReply((msToMsf(ms - (track?.startMs ?? 0)) << 8 | (track?.number ?? 1)) >>> 0, 4);
    }

    /** A length has no track, so TMSF is MSF here: programs build a TMSF position from it. */
    private lengthReply(ms: number): MciReply {
        return this.format === MCI_FORMAT_MILLISECONDS ? { value: ms >>> 0 } : packedReply(msToMsf(ms), 3);
    }

    private status(flags: number, block: MciBlock): MciReply {
        if (!(flags & MCI_STATUS_ITEM)) throw new MciError(MCIERR_MISSING_PARAMETER);
        const cd = virtualCd(), item = block.read(1);
        switch (item) {
            case MCI_STATUS_READY:
            case MCI_STATUS_MEDIA_PRESENT: return yes(cd.hasMedia());
            case MCI_STATUS_MODE: return modeReply(this.mode);
            case MCI_STATUS_TIME_FORMAT: return formatReply(this.format);
        }
        const needsTrack = item === STATUS_TYPE_TRACK;
        if (!needsTrack && item !== MCI_STATUS_NUMBER_OF_TRACKS && item !== MCI_STATUS_CURRENT_TRACK
            && item !== MCI_STATUS_LENGTH && item !== MCI_STATUS_POSITION) throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        if (!cd.hasMedia()) throw new MciError(MCIERR_HARDWARE);
        let track: CdTrack | null = null;
        if (flags & MCI_TRACK || needsTrack) {
            track = cd.track(flags & MCI_TRACK ? block.read(2) : cd.currentTrackNumber() || 1);
            if (!track) throw new MciError(MCIERR_OUTOFRANGE);
        }
        switch (item) {
            case MCI_STATUS_NUMBER_OF_TRACKS: return { value: cd.numberOfTracks() };
            case MCI_STATUS_CURRENT_TRACK: return { value: cd.currentTrackNumber() || 1 };
            case MCI_STATUS_LENGTH: return this.lengthReply(track ? track.lengthMs : cd.discLengthMs());
            case MCI_STATUS_POSITION: return this.positionReply(track ? track.startMs : flags & MCI_STATUS_START ? 0 : cd.positionMs());
            default: return track!.isAudio ? { value: TRACK_AUDIO, text: "audio" } : { value: TRACK_OTHER, text: "other" };
        }
    }
}

export const CD_AUDIO_TYPE: MciType = {
    name: "CDAudio",
    id: MCI_DEVTYPE_CD_AUDIO,
    product: "CD Audio",
    single: true,
    shareable: true,
    capability(item) {
        return capabilityOf({ id: this.id, typeName: "cdaudio" }, {
            [MCI_GETDEVCAPS_HAS_AUDIO]: true, [MCI_GETDEVCAPS_CAN_PLAY]: true, [MCI_GETDEVCAPS_CAN_EJECT]: true,
        }, item);
    },
    open: (_file, host) => new CdAudio(host),
};
