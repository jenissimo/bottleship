/**
 * What the MCI core and its device drivers share: the numbers of mmsystem.h and digitalv.h,
 * the parameter block of one command, and the interface a driver implements.
 */

/** Error numbers of MCI (MCIERR_BASE = 256). */
export const MCIERR_INVALID_DEVICE_ID = 257;
export const MCIERR_UNRECOGNIZED_KEYWORD = 259;
export const MCIERR_UNRECOGNIZED_COMMAND = 261;
export const MCIERR_HARDWARE = 262;
export const MCIERR_INVALID_DEVICE_NAME = 263;
export const MCIERR_DEVICE_OPEN = 265;
export const MCIERR_MISSING_COMMAND_STRING = 267;
export const MCIERR_PARAM_OVERFLOW = 268;
export const MCIERR_MISSING_STRING_ARGUMENT = 269;
export const MCIERR_BAD_INTEGER = 270;
export const MCIERR_MISSING_PARAMETER = 273;
export const MCIERR_UNSUPPORTED_FUNCTION = 274;
export const MCIERR_FILE_NOT_FOUND = 275;
export const MCIERR_INTERNAL = 277;
export const MCIERR_CANNOT_USE_ALL = 279;
export const MCIERR_MULTIPLE = 280;
export const MCIERR_OUTOFRANGE = 282;
export const MCIERR_FLAGS_NOT_COMPATIBLE = 284;
export const MCIERR_FILE_NOT_SAVED = 286;
export const MCIERR_DEVICE_TYPE_REQUIRED = 287;
export const MCIERR_DUPLICATE_ALIAS = 289;
export const MCIERR_BAD_CONSTANT = 290;
export const MCIERR_MUST_USE_SHAREABLE = 291;
export const MCIERR_MISSING_DEVICE_NAME = 292;
export const MCIERR_BAD_TIME_FORMAT = 293;
export const MCIERR_NO_CLOSING_QUOTE = 294;
export const MCIERR_DUPLICATE_FLAGS = 295;
export const MCIERR_INVALID_FILE = 296;
export const MCIERR_NULL_PARAMETER_BLOCK = 297;
export const MCIERR_NEW_REQUIRES_ALIAS = 299;
export const MCIERR_NOTIFY_ON_AUTO_OPEN = 300;
export const MCIERR_NONAPPLICABLE_FUNCTION = 302;
export const MCIERR_EXTRA_CHARACTERS = 305;
export const MCIERR_NO_INTEGER = 312;
export const MCIERR_WAVE_INPUTSUNSUITABLE = 328;
export const MCIERR_SEQ_DIV_INCOMPATIBLE = 336;
export const MCIERR_SEQ_NOMIDIPRESENT = 343;
export const MCIERR_NO_WINDOW = 346;

export const MCI_OPEN = 0x0803;
export const MCI_CLOSE = 0x0804;
export const MCI_PLAY = 0x0806;
export const MCI_SEEK = 0x0807;
export const MCI_STOP = 0x0808;
export const MCI_PAUSE = 0x0809;
export const MCI_INFO = 0x080a;
export const MCI_GETDEVCAPS = 0x080b;
export const MCI_SET = 0x080d;
export const MCI_STEP = 0x080e;
export const MCI_RECORD = 0x080f;
export const MCI_SYSINFO = 0x0810;
export const MCI_BREAK = 0x0811;
export const MCI_SAVE = 0x0813;
export const MCI_STATUS = 0x0814;
export const MCI_CUE = 0x0830;
export const MCI_REALIZE = 0x0840;
export const MCI_WINDOW = 0x0841;
export const MCI_PUT = 0x0842;
export const MCI_WHERE = 0x0843;
export const MCI_UPDATE = 0x0854;
export const MCI_RESUME = 0x0855;
export const MCI_SETAUDIO = 0x0873;

export const MCI_NOTIFY = 0x1;
export const MCI_WAIT = 0x2;
export const MCI_FROM = 0x4;
export const MCI_TO = 0x8;
export const MCI_TRACK = 0x10;
export const MCI_TEST = 0x20;

export const MCI_OPEN_SHAREABLE = 0x100;
export const MCI_OPEN_ELEMENT = 0x200;
export const MCI_OPEN_ALIAS = 0x400;
export const MCI_OPEN_TYPE_ID = 0x1000;
export const MCI_OPEN_TYPE = 0x2000;
export const MCI_DGV_OPEN_WS = 0x10000;
export const MCI_DGV_OPEN_PARENT = 0x20000;

export const MCI_SEEK_TO_START = 0x100;
export const MCI_SEEK_TO_END = 0x200;

export const MCI_STATUS_ITEM = 0x100;
export const MCI_STATUS_START = 0x200;
export const MCI_DGV_STATUS_LEFT = 0x80000;
export const MCI_DGV_STATUS_RIGHT = 0x100000;

export const MCI_INFO_PRODUCT = 0x100;
export const MCI_INFO_FILE = 0x200;
export const MCI_INFO_VERSION = 0x400;
export const MCI_DGV_INFO_TEXT = 0x10000;
export const MCI_WAVE_INPUT = 0x400000;
export const MCI_WAVE_OUTPUT = 0x800000;

export const MCI_SET_DOOR_OPEN = 0x100;
export const MCI_SET_DOOR_CLOSED = 0x200;
export const MCI_SET_TIME_FORMAT = 0x400;
export const MCI_SET_AUDIO = 0x800;
export const MCI_SET_VIDEO = 0x1000;
export const MCI_SET_ON = 0x2000;
export const MCI_SET_OFF = 0x4000;
/** What SET turns on and off, or opens, on a device that has such things. */
export const MCI_SET_SWITCHES = 0x7b00;
export const MCI_DGV_SET_SEEK_EXACTLY = 0x10000;
export const MCI_DGV_SET_SPEED = 0x20000;
export const MCI_WAVE_SET_FORMAT = 0x3f0000;
export const MCI_WAVE_SET_DEVICES = 0xcc00000;
export const MCI_SEQ_SET_TEMPO = 0x10000;
export const MCI_SEQ_SET_PORT = 0x20000;
export const MCI_SEQ_SET_SLAVE = 0x40000;
export const MCI_SEQ_SET_MASTER = 0x80000;
export const MCI_SEQ_SET_OFFSET = 0x1000000;

export const MCI_DGV_PLAY_REPEAT = 0x10000;
export const MCI_DGV_PLAY_REVERSE = 0x20000;
export const MCI_DGV_PLAY_FULLSCREEN = 0x2000000;
export const MCI_DGV_STEP_REVERSE = 0x10000;
export const MCI_DGV_STEP_FRAMES = 0x20000;

export const MCI_DGV_SETAUDIO_LEFT = 0x200000;
export const MCI_DGV_SETAUDIO_RIGHT = 0x400000;
export const MCI_DGV_SETAUDIO_ITEM = 0x800000;
export const MCI_DGV_SETAUDIO_VALUE = 0x1000000;
export const MCI_DGV_SETAUDIO_VOLUME = 0x4002;
/** Volume that plays a file at its recorded level. */
export const MCI_DGV_FULL_VOLUME = 1000;

export const MCI_DGV_RECT = 0x10000;
export const MCI_DGV_PUT_SOURCE = 0x20000;
export const MCI_DGV_PUT_DESTINATION = 0x40000;
export const MCI_DGV_PUT_FRAME = 0x80000;
export const MCI_DGV_PUT_VIDEO = 0x100000;
export const MCI_DGV_PUT_WINDOW = 0x200000;
export const MCI_DGV_PUT_CLIENT = 0x400000;

export const MCI_DGV_WINDOW_HWND = 0x10000;
export const MCI_DGV_WINDOW_STATE = 0x40000;
export const MCI_DGV_WINDOW_TEXT = 0x80000;

export const MCI_BREAK_KEY = 0x100;
export const MCI_BREAK_HWND = 0x200;
export const MCI_BREAK_OFF = 0x400;

export const MCI_SYSINFO_QUANTITY = 0x100;
export const MCI_SYSINFO_OPEN = 0x200;
export const MCI_SYSINFO_NAME = 0x400;
export const MCI_SYSINFO_INSTALLNAME = 0x800;

export const MCI_STATUS_LENGTH = 1;
export const MCI_STATUS_POSITION = 2;
export const MCI_STATUS_NUMBER_OF_TRACKS = 3;
export const MCI_STATUS_MODE = 4;
export const MCI_STATUS_MEDIA_PRESENT = 5;
export const MCI_STATUS_TIME_FORMAT = 6;
export const MCI_STATUS_READY = 7;
export const MCI_STATUS_CURRENT_TRACK = 8;
export const MCI_DGV_STATUS_HWND = 0x4001;
export const MCI_DGV_STATUS_SPEED = 0x4003;
export const MCI_DGV_STATUS_AUDIO = 0x4014;
export const MCI_DGV_STATUS_VIDEO = 0x4018;
export const MCI_DGV_STATUS_VOLUME = 0x4019;

export const MCI_GETDEVCAPS_CAN_RECORD = 1;
export const MCI_GETDEVCAPS_HAS_AUDIO = 2;
export const MCI_GETDEVCAPS_HAS_VIDEO = 3;
export const MCI_GETDEVCAPS_DEVICE_TYPE = 4;
export const MCI_GETDEVCAPS_USES_FILES = 5;
export const MCI_GETDEVCAPS_COMPOUND_DEVICE = 6;
export const MCI_GETDEVCAPS_CAN_EJECT = 7;
export const MCI_GETDEVCAPS_CAN_PLAY = 8;
export const MCI_GETDEVCAPS_CAN_SAVE = 9;

export const MCI_FORMAT_MILLISECONDS = 0;
export const MCI_FORMAT_MSF = 2;
export const MCI_FORMAT_FRAMES = 3;
export const MCI_FORMAT_SMPTE_24 = 4;
export const MCI_FORMAT_SMPTE_25 = 5;
export const MCI_FORMAT_SMPTE_30 = 6;
export const MCI_FORMAT_SMPTE_30DROP = 7;
export const MCI_FORMAT_BYTES = 8;
export const MCI_FORMAT_SAMPLES = 9;
export const MCI_FORMAT_TMSF = 10;
export const MCI_SEQ_FORMAT_SONGPTR = 0x4001;

export const MCI_DEVTYPE_CD_AUDIO = 516;
export const MCI_DEVTYPE_DIGITAL_VIDEO = 520;
export const MCI_DEVTYPE_WAVEFORM_AUDIO = 522;
export const MCI_DEVTYPE_SEQUENCER = 523;

export const MCI_NOTIFY_SUCCESSFUL = 1;
export const MCI_NOTIFY_SUPERSEDED = 2;
export const MCI_NOTIFY_ABORTED = 4;
export const MCI_NOTIFY_FAILURE = 8;

export type MciMode = "stopped" | "playing" | "paused" | "open";

// @transient(constant table)
const MODE_CODES: Readonly<Record<MciMode, number>> = { stopped: 525, playing: 526, paused: 529, open: 530 };

// @transient(constant table)
const FORMAT_NAMES: Readonly<Record<number, string>> = {
    [MCI_FORMAT_MILLISECONDS]: "milliseconds",
    [MCI_FORMAT_MSF]: "msf",
    [MCI_FORMAT_FRAMES]: "frames",
    [MCI_FORMAT_SMPTE_24]: "smpte 24",
    [MCI_FORMAT_SMPTE_25]: "smpte 25",
    [MCI_FORMAT_SMPTE_30]: "smpte 30",
    [MCI_FORMAT_SMPTE_30DROP]: "smpte 30 drop",
    [MCI_FORMAT_BYTES]: "bytes",
    [MCI_FORMAT_SAMPLES]: "samples",
    [MCI_FORMAT_TMSF]: "tmsf",
    [MCI_SEQ_FORMAT_SONGPTR]: "song pointer",
};

/** Ends a command with an MCI error number. */
export class MciError extends Error {
    constructor(readonly code: number) {
        super(`MCI error ${code}`);
    }
}

/** Ends an OPEN that has to wait for a file or a decoder: the call runs again once `ready` is done. */
export class MciPending extends Error {
    constructor(readonly ready: Promise<unknown>) {
        super("MCI: not ready yet");
    }
}

/**
 * The parameter block of a command, by slots: slot n is the DWORD n+1 of the structure, as
 * dwCallback comes first. A string command fills the same slots, so a driver sees one form.
 */
export interface MciBlock {
    readonly callback: number;
    read(slot: number): number;
    text(slot: number): string;
}

/** What a command answers: `value` for a program that passes a structure, `text` for a string command. */
export interface MciReply {
    value?: number;
    text?: string;
    rect?: readonly number[];
}

/** What a driver gets from the device that owns it. */
export interface MciHost {
    /** The play is over without a command: its end, a failure, another owner of the drive. The
     *  driver's last act, as the device may close it in here. */
    ended(status: number): void;
    /** A caller of PLAY with MCI_WAIT is blocked on the running play. */
    readonly awaited: boolean;
}

export interface MciDriver {
    readonly mode: MciMode;
    /** A play is running or can go on, so its notification still waits. */
    readonly hasPlay: boolean;
    /** The promise of a PLAY is done when the play has started. */
    command(message: number, flags: number, block: MciBlock): MciReply | void | Promise<void>;
    /** Ends the play without a notification and releases what the device holds. */
    close(): void;
}

export interface MciFile {
    /** As the program named it. */
    readonly name: string;
    /** Full path in the guest. */
    readonly path: string;
    readonly bytes: Uint8Array;
}

/** The type-specific part of an OPEN. */
export interface MciOpenWindow {
    style: number;
    parent: number;
}

export interface MciType {
    /** Name under which Windows installs the driver. */
    readonly name: string;
    readonly id: number;
    readonly product: string;
    /** One device for the whole system, whose element is a drive and not a file. */
    readonly single?: boolean;
    /** False: MCI_OPEN_SHAREABLE is refused. */
    readonly shareable: boolean;
    capability(item: number): MciReply | null;
    /** Null `file`: a recording to be made ("new"), or a device that plays no files. */
    open(file: MciFile | null, host: MciHost, window: MciOpenWindow, mayWait: boolean): MciDriver;
}

export function yes(value: boolean): MciReply {
    return { value: value ? 1 : 0, text: value ? "true" : "false" };
}

export function onOff(value: boolean): MciReply {
    return { value: value ? 1 : 0, text: value ? "on" : "off" };
}

export function modeReply(mode: MciMode): MciReply {
    return { value: MODE_CODES[mode], text: mode };
}

export function formatReply(format: number): MciReply {
    return { value: format, text: FORMAT_NAMES[format] };
}

/** A time packed with one field per byte, the first in the lowest. */
export function packedReply(packed: number, fields: 3 | 4): MciReply {
    const text: string[] = [];
    for (let i = 0; i < fields; i++) text.push(String((packed >>> (i * 8)) & 0xff).padStart(2, "0"));
    return { value: packed >>> 0, text: text.join(":") };
}

/** GETDEVCAPS of the usual items. */
export function capabilityOf(
    type: { id: number; typeName: string }, can: Partial<Record<number, boolean>>, item: number,
): MciReply | null {
    if (item === MCI_GETDEVCAPS_DEVICE_TYPE) return { value: type.id, text: type.typeName };
    const answer = can[item];
    if (answer !== undefined) return yes(answer);
    return item >= MCI_GETDEVCAPS_CAN_RECORD && item <= MCI_GETDEVCAPS_CAN_SAVE ? yes(false) : null;
}

/** Time format, transport state and the STATUS items of a device that holds one file with one track. */
export abstract class MciFileDriver implements MciDriver {
    mode: MciMode = "stopped";

    protected constructor(protected readonly host: MciHost, protected readonly file: MciFile | null, protected format: number) {}

    get hasPlay(): boolean {
        return this.mode === "playing" || this.mode === "paused";
    }

    abstract command(message: number, flags: number, block: MciBlock): MciReply | void | Promise<void>;
    abstract close(): void;

    /** Both in the current time format. */
    protected abstract length(): number;
    protected abstract position(): number;
    protected abstract statusItem(item: number, flags: number): MciReply | null;

    protected time(value: number): MciReply {
        return { value };
    }

    protected status(flags: number, block: MciBlock): MciReply {
        if (!(flags & MCI_STATUS_ITEM)) throw new MciError(MCIERR_MISSING_PARAMETER);
        const item = block.read(1);
        if (flags & MCI_TRACK) {
            if (item !== MCI_STATUS_LENGTH && item !== MCI_STATUS_POSITION) throw new MciError(MCIERR_FLAGS_NOT_COMPATIBLE);
            if (block.read(2) !== 1) throw new MciError(MCIERR_OUTOFRANGE);
        }
        switch (item) {
            case MCI_STATUS_LENGTH: return this.time(this.length());
            case MCI_STATUS_POSITION: return this.time(flags & (MCI_TRACK | MCI_STATUS_START) ? 0 : this.position());
            case MCI_STATUS_NUMBER_OF_TRACKS:
            case MCI_STATUS_CURRENT_TRACK: return { value: 1 };
            case MCI_STATUS_MODE: return modeReply(this.mode);
            case MCI_STATUS_MEDIA_PRESENT:
            case MCI_STATUS_READY: return yes(true);
            case MCI_STATUS_TIME_FORMAT: return formatReply(this.format);
        }
        const reply = this.statusItem(item, flags);
        if (!reply) throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        return reply;
    }

    /** FROM and TO of a PLAY in the current time format, null where the command has none. */
    protected range(flags: number, block: MciBlock): { from: number | null; to: number | null } {
        const from = flags & MCI_FROM ? block.read(0) : null, to = flags & MCI_TO ? block.read(1) : null;
        if (this.isBeyondEnd(from ?? 0) || this.isBeyondEnd(to ?? 0)) throw new MciError(MCIERR_OUTOFRANGE);
        return { from, to };
    }

    protected isBeyondEnd(value: number): boolean {
        const length = this.length();
        return length > 0 && value > length;
    }

    /** Where a SEEK goes, in the current time format. */
    protected seekTarget(flags: number, block: MciBlock): number {
        const target = flags & (MCI_SEEK_TO_START | MCI_SEEK_TO_END | MCI_TO);
        if (!target) throw new MciError(MCIERR_MISSING_PARAMETER);
        if (target & (target - 1)) throw new MciError(MCIERR_FLAGS_NOT_COMPATIBLE);
        const to = target === MCI_SEEK_TO_START ? 0 : target === MCI_SEEK_TO_END ? this.length() : block.read(0);
        if (this.isBeyondEnd(to)) throw new MciError(MCIERR_OUTOFRANGE);
        return to;
    }
}
