/**
 * The words of MCI command strings. Each device type has a table that says which message a verb
 * is and which flag and which slot of the parameter block a word fills, so that a string command
 * becomes the same message, flags and block that a program gives to mciSendCommand.
 */
import {
    MCI_BREAK, MCI_CLOSE, MCI_CUE, MCI_GETDEVCAPS, MCI_INFO, MCI_OPEN, MCI_PAUSE, MCI_PLAY, MCI_PUT,
    MCI_REALIZE, MCI_RECORD, MCI_RESUME, MCI_SAVE, MCI_SEEK, MCI_SET, MCI_SETAUDIO, MCI_STATUS, MCI_STEP,
    MCI_STOP, MCI_SYSINFO, MCI_UPDATE, MCI_WHERE, MCI_WINDOW,
    MCIERR_BAD_CONSTANT, MCIERR_BAD_INTEGER, MCIERR_DUPLICATE_FLAGS, MCIERR_EXTRA_CHARACTERS,
    MCIERR_FLAGS_NOT_COMPATIBLE, MCIERR_MISSING_STRING_ARGUMENT, MCIERR_NO_CLOSING_QUOTE, MCIERR_NO_INTEGER,
    MCIERR_UNRECOGNIZED_KEYWORD, MciError, type MciBlock,
} from "./winmm-mci-device";

type Values = Readonly<Record<string, number>>;

type Word =
    | { kind: "flag"; bit: number }
    | { kind: "integer" | "string" | "rect"; bit: number; slot: number }
    /** The next words name a value. */
    | { kind: "choice"; bit: number; slot: number; values: Values }
    /** The word itself is the value, as the items of STATUS are. */
    | { kind: "item"; bit: number; slot: number; value: number };

export interface MciVerb {
    message: number;
    words: Readonly<Record<string, Word>>;
    /** Text without a keyword before it, as the file name of SAVE. */
    plain?: { bit: number; slot: number };
    /** No device does this, so its words are not looked at. */
    refused?: boolean;
}

export type MciVerbs = Readonly<Record<string, MciVerb>>;

const flag = (bit: number): Word => ({ kind: "flag", bit });
const integer = (bit: number, slot: number): Word => ({ kind: "integer", bit, slot });
const string = (bit: number, slot: number): Word => ({ kind: "string", bit, slot });
const rect = (bit: number): Word => ({ kind: "rect", bit, slot: 0 });
const choice = (bit: number, slot: number, values: Values): Word => ({ kind: "choice", bit, slot, values });
const items = (bit: number, slot: number, values: Values): Record<string, Word> =>
    Object.fromEntries(Object.entries(values).map(([word, value]) => [word, { kind: "item", bit, slot, value }]));

const verb = (message: number, words: Record<string, Word> = {}, plain?: MciVerb["plain"]): MciVerb => ({ message, words, plain });
const refused = (message: number): MciVerb => ({ message, words: {}, refused: true });

const FROM_TO = { "from": integer(0x4, 0), "to": integer(0x8, 1) };
const SEEK = verb(MCI_SEEK, { "to start": flag(0x100), "to end": flag(0x200), "to": integer(0x8, 0) });
const MILLISECONDS = { "milliseconds": 0, "ms": 0 };
const SWITCHES = {
    "door open": flag(0x100), "door closed": flag(0x200),
    "audio": choice(0x800, 1, { "all": 0, "left": 1, "right": 2 }),
    "video": flag(0x1000), "on": flag(0x2000), "off": flag(0x4000),
};
const STATUS_ITEMS = {
    "length": 1, "position": 2, "number of tracks": 3, "mode": 4, "media present": 5, "time format": 6,
    "ready": 7, "current track": 8,
};
const STATUS_WORDS = { "track": integer(0x10, 2), "start": flag(0x200) };
const CAPABILITY_ITEMS = {
    "can record": 1, "has audio": 2, "has video": 3, "device type": 4, "uses files": 5, "compound device": 6,
    "can eject": 7, "can play": 8, "can save": 9,
};
const OPEN = {
    "type": string(0x2000, 1), "element": string(0x200, 2), "alias": string(0x400, 3), "shareable": flag(0x100),
};

// @transient(constant table)
const CORE: MciVerbs = {
    "open": verb(MCI_OPEN, OPEN),
    "close": verb(MCI_CLOSE),
    "play": verb(MCI_PLAY, FROM_TO),
    "record": verb(MCI_RECORD, { ...FROM_TO, "insert": flag(0x100), "overwrite": flag(0x200) }),
    "seek": SEEK,
    "stop": verb(MCI_STOP),
    "pause": verb(MCI_PAUSE),
    "resume": verb(MCI_RESUME),
    "status": verb(MCI_STATUS, { ...items(0x100, 1, STATUS_ITEMS), ...STATUS_WORDS }),
    "capability": verb(MCI_GETDEVCAPS, items(0x100, 1, CAPABILITY_ITEMS)),
    "info": verb(MCI_INFO, { "product": flag(0x100), "upc": flag(0x400), "identity": flag(0x800) }),
    "set": verb(MCI_SET, { "time format": choice(0x400, 0, MILLISECONDS), ...SWITCHES }),
    "sysinfo": verb(MCI_SYSINFO, {
        "quantity": flag(0x100), "open": flag(0x200), "installname": flag(0x800), "name": integer(0x400, 2),
    }),
    "break": verb(MCI_BREAK, { "on": integer(0x100, 0), "off": flag(0x400) }),
    "save": verb(MCI_SAVE, {}, { bit: 0x100, slot: 0 }),
    "load": refused(0x850),
};

// @transient(constant table)
const CD_AUDIO: MciVerbs = {
    ...CORE,
    "status": verb(MCI_STATUS, { ...items(0x100, 1, { ...STATUS_ITEMS, "type": 0x4001 }), ...STATUS_WORDS }),
    "set": verb(MCI_SET, { "time format": choice(0x400, 0, { "msf": 2, "tmsf": 10, ...MILLISECONDS }), ...SWITCHES }),
};

// @transient(constant table)
const WAVE_AUDIO: MciVerbs = {
    ...CORE,
    "open": verb(MCI_OPEN, { ...OPEN, "buffer": integer(0x10000, 4) }),
    "play": verb(MCI_PLAY, { ...FROM_TO, "hold": flag(0x1000000) }),
    "status": verb(MCI_STATUS, {
        ...items(0x100, 1, {
            ...STATUS_ITEMS, "format tag": 0x4001, "channels": 0x4002, "samplespersec": 0x4003, "bytespersec": 0x4004,
            "alignment": 0x4005, "bitspersample": 0x4006, "level": 0x4007, "input": 0x400000, "output": 0x800000,
        }),
        ...STATUS_WORDS,
    }),
    "capability": verb(MCI_GETDEVCAPS, items(0x100, 1, { ...CAPABILITY_ITEMS, "inputs": 0x4001, "outputs": 0x4002 })),
    "info": verb(MCI_INFO, { "product": flag(0x100), "file": flag(0x200), "input": flag(0x400000), "output": flag(0x800000) }),
    "set": verb(MCI_SET, {
        "time format": choice(0x400, 0, { "bytes": 8, "samples": 9, ...MILLISECONDS }), ...SWITCHES,
        "any input": flag(0x4000000), "any output": flag(0x8000000), "input": integer(0x400000, 2), "output": integer(0x800000, 3),
        "format tag": choice(0x10000, 4, { "pcm": 1 }), "channels": integer(0x20000, 5), "samplespersec": integer(0x40000, 6),
        "bytespersec": integer(0x80000, 7), "alignment": integer(0x100000, 8), "bitspersample": integer(0x200000, 9),
    }),
    "cue": verb(MCI_CUE, { "input": flag(0x400000), "output": flag(0x800000) }),
    "delete": refused(0x856),
};

// @transient(constant table)
const SEQUENCER: MciVerbs = {
    ...CORE,
    "status": verb(MCI_STATUS, {
        ...items(0x100, 1, {
            ...STATUS_ITEMS, "tempo": 0x4002, "port": 0x4003, "slave": 0x4007, "master": 0x4008, "offset": 0x4009,
            "division type": 0x400a,
        }),
        ...STATUS_WORDS,
    }),
    "info": verb(MCI_INFO, { "product": flag(0x100), "file": flag(0x200) }),
    "set": verb(MCI_SET, {
        "time format": choice(0x400, 0, {
            "smpte 24": 4, "smpte 25": 5, "smpte 30": 6, "smpte 30 drop": 7, "song pointer": 0x4001, ...MILLISECONDS,
        }),
        ...SWITCHES,
        "tempo": integer(0x10000, 2), "port": choice(0x20000, 3, { "none": 0xfffd, "mapper": 0xffffffff }),
        "slave": choice(0x40000, 4, { "file": 0x4002, "midi": 0x4003, "smpte": 0x4004, "none": 0xfffd }),
        "master": choice(0x80000, 5, { "midi": 0x4003, "smpte": 0x4004, "none": 0xfffd }),
        "offset": integer(0x1000000, 6),
    }),
};

const PLACES = { "source": flag(0x20000), "destination": flag(0x40000), "frame": flag(0x80000), "video": flag(0x100000), "window": flag(0x200000) };

/** Every command of digital video also takes "test". */
const withTest = (verbs: MciVerbs): MciVerbs => Object.fromEntries(Object.entries(verbs).map(([name, entry]) =>
    [name, name === "open" || name === "close" ? entry : { ...entry, words: { ...entry.words, "test": flag(0x20) } }]));

// @transient(constant table)
const DIGITAL_VIDEO: MciVerbs = withTest({
    ...CORE,
    "open": verb(MCI_OPEN, {
        ...OPEN, "style": choice(0x10000, 4, { "overlapped": 0xcf0000, "popup": 0x80880000, "child": 0x40000000 }),
        "parent": integer(0x20000, 5), "nostatic": flag(0x40000), "16": flag(0x80000), "32": flag(0x100000),
    }),
    "play": verb(MCI_PLAY, {
        ...FROM_TO, "repeat": flag(0x10000), "reverse": flag(0x20000), "window": flag(0x1000000),
        "fullscreen": flag(0x2000000), "fullscreen by 2": flag(0x4000000),
    }),
    "status": verb(MCI_STATUS, {
        ...items(0x100, 1, {
            ...STATUS_ITEMS, "window handle": 0x4001, "speed": 0x4003, "palette handle": 0x4004, "file format": 0x4008,
            "frame rate": 0x400e, "bass": 0x400f, "seek exactly": 0x4011, "audio": 0x4014, "treble": 0x4016, "unsaved": 0x4017,
            "video": 0x4018, "volume": 0x4019, "window visible": 0x4021, "window minimized": 0x4022, "window maximized": 0x4023,
            "pause mode": 0x4026, "samplespersec": 0x4027, "bytespersec": 0x4028, "alignment": 0x4029, "bitspersample": 0x402a,
            "bitsperpel": 0x402b, "forward": 0x402c, "audio stream": 0x402d, "video stream": 0x402e,
            "frames skipped": 0x8001, "play speed": 0x8002, "audio breaks": 0x8003,
        }),
        ...STATUS_WORDS,
        "nominal": flag(0x20000), "reference": integer(0x40000, 3), "left": flag(0x80000), "right": flag(0x100000),
        "input": flag(0x400000), "output": flag(0x800000), "record": flag(0x1000000),
    }),
    "capability": verb(MCI_GETDEVCAPS, items(0x100, 1, {
        ...CAPABILITY_ITEMS, "can lock": 0x4000, "can stretch": 0x4001, "can freeze": 0x4002, "windows": 0x4003,
        "can reverse": 0x4004, "has still": 0x4005, "uses palettes": 0x4006, "can stretch input": 0x4008, "can test": 0x4009,
        "maximum play rate": 0x400a, "minimum play rate": 0x400b,
    })),
    "info": verb(MCI_INFO, {
        "product": flag(0x100), "file": flag(0x200), "version": flag(0x400), "usage": flag(0x4000), "window text": flag(0x10000),
    }),
    "set": verb(MCI_SET, {
        "time format": choice(0x400, 0, { "frames": 3, "bytes": 8, ...MILLISECONDS }), ...SWITCHES,
        "seek exactly": flag(0x10000), "speed": integer(0x20000, 3), "still": flag(0x40000),
        "file format": choice(0x80000, 2, { "avss": 0x4000, "avi": 0x4001 }),
    }),
    "setaudio": verb(MCI_SETAUDIO, {
        ...items(0x800000, 0, {
            "treble": 0x4000, "bass": 0x4001, "volume": 0x4002, "stream": 0x4003, "source": 0x4004, "samplespersec": 0x4005,
            "bytespersec": 0x4006, "alignment": 0x4007, "bitspersample": 0x4008,
        }),
        "to": choice(0x1000000, 1, { "left": 1, "right": 2, "average": 0x4000, "stereo": 0 }), "over": integer(0x10000, 2),
        "clocktime": flag(0x20000), "algorithm": string(0x40000, 3), "quality": string(0x80000, 4), "record": flag(0x100000),
        "left": flag(0x200000), "right": flag(0x400000), "input": flag(0x2000000), "output": flag(0x4000000),
        "on": flag(0x2000), "off": flag(0x4000),
    }),
    "put": verb(MCI_PUT, { "at": rect(0x10000), ...PLACES, "client": flag(0x400000) }),
    "where": verb(MCI_WHERE, { ...PLACES, "max": flag(0x400000) }),
    "window": verb(MCI_WINDOW, {
        "handle": choice(0x10000, 0, { "default": 0 }),
        "state": choice(0x40000, 1, {
            "hide": 0, "show normal": 1, "show minimized": 2, "minimized": 2, "show maximized": 3, "show noactivate": 4,
            "show": 5, "minimize": 6, "show min noactive": 7, "show na": 8, "no action": 8, "restore": 9,
        }),
        "text": string(0x80000, 2),
    }),
    "step": verb(MCI_STEP, { "reverse": flag(0x10000), "by": integer(0x20000, 0) }),
    "cue": verb(MCI_CUE, { "input": flag(0x10000), "output": flag(0x20000), "to": integer(0x8, 0), "noshow": flag(0x40000) }),
    "stop": verb(MCI_STOP, { "hold": flag(0x10000) }),
    "update": verb(MCI_UPDATE, { "at": rect(0x10000), "hdc": integer(0x20000, 4), "paint": flag(0x40000) }),
    "realize": verb(MCI_REALIZE, { "normal": flag(0x10000), "background": flag(0x20000) }),
    "freeze": refused(0x844), "unfreeze": refused(0x845), "configure": refused(0x87a), "capture": refused(0x870),
    "copy": refused(0x852), "cut": refused(0x851), "delete": refused(0x856), "list": refused(0x878), "monitor": refused(0x871),
    "paste": refused(0x853), "quality": refused(0x877), "reserve": refused(0x872), "restore": refused(0x87b),
    "setvideo": refused(0x876), "signal": refused(0x875), "undo": refused(0x879),
});

// @transient(constant table)
const TABLES: Readonly<Record<string, MciVerbs>> = {
    avivideo: DIGITAL_VIDEO, cdaudio: CD_AUDIO, mpegvideo: DIGITAL_VIDEO, sequencer: SEQUENCER, waveaudio: WAVE_AUDIO,
};

/** The entry of a verb, for a device type or, without one, as any type has it. */
export function mciVerb(name: string, type?: string): MciVerb | undefined {
    const key = name.toLowerCase();
    const tables = type ? [TABLES[type.toLowerCase()] ?? CORE] : [CORE, ...Object.values(TABLES)];
    return tables.find(table => Object.hasOwn(table, key))?.[key];
}

/** A message that some type has a verb for: a device that cannot do it refuses, others go unnoticed. */
export function isMciMessage(message: number): boolean {
    return Object.values(TABLES).some(table => Object.values(table).some(entry => entry.message === message));
}

export interface MciToken {
    text: string;
    quoted: boolean;
}

export function splitMciCommand(command: string): MciToken[] {
    const tokens: MciToken[] = [];
    for (let at = 0; ;) {
        while (at < command.length && /\s/.test(command[at])) at++;
        if (at >= command.length) return tokens;
        const quoted = command[at] === '"';
        const end = quoted ? command.indexOf('"', at + 1) : command.slice(at).search(/\s|$/) + at;
        if (end < 0) throw new MciError(MCIERR_NO_CLOSING_QUOTE);
        tokens.push({ text: command.slice(quoted ? at + 1 : at, end), quoted });
        at = quoted ? end + 1 : end;
        if (quoted && at < command.length && !/\s/.test(command[at])) throw new MciError(MCIERR_EXTRA_CHARACTERS);
    }
}

/** A number, or up to four of them with colons between, the first in the lowest byte. */
function parseMciInteger(text: string | undefined): number {
    if (text !== undefined && /^[+-]?\d+$/.test(text)) {
        const value = Number(text);
        if (value >= -0x80000000 && value <= 0xffffffff) return value >>> 0;
    } else if (text !== undefined && /^\d+(?::\d+){1,3}$/.test(text)) {
        const fields = text.split(":").map(Number);
        if (fields.every(field => field <= 0xff)) return fields.reduce((packed, field, i) => packed | (field << (i * 8)), 0) >>> 0;
    }
    throw new MciError(MCIERR_BAD_INTEGER);
}

const LONGEST_PHRASE = 4;

/** The longest run of unquoted tokens from `at` on that `words` knows. */
function phraseAt<T>(tokens: readonly MciToken[], at: number, words: Readonly<Record<string, T>>): { size: number; word: T } | null {
    for (let size = Math.min(LONGEST_PHRASE, tokens.length - at); size > 0; size--) {
        const run = tokens.slice(at, at + size);
        if (run.some(token => token.quoted)) continue;
        const key = run.map(token => token.text.toLowerCase()).join(" ");
        if (Object.hasOwn(words, key)) return { size, word: words[key] };
    }
    return null;
}

// @transient(constant table)
const COMMON: Readonly<Record<string, Word>> = { "notify": flag(0x1), "wait": flag(0x2) };

/** The block that the words of a string command filled. */
export class MciStringBlock implements MciBlock {
    private readonly values: (number | string)[] = [];

    constructor(readonly callback: number) {}

    set(slot: number, value: number | string): void {
        this.values[slot] = value;
    }

    read(slot: number): number {
        const value = this.values[slot];
        return typeof value === "number" ? value : 0;
    }

    text(slot: number): string {
        const value = this.values[slot];
        return typeof value === "string" ? value : "";
    }
}

/** Reads the words behind the device name into `block` and returns the flags they stand for. */
export function parseMciWords(entry: MciVerb, tokens: readonly MciToken[], block: MciStringBlock): number {
    let flags = 0;
    if (entry.refused) {
        for (const token of tokens) flags |= token.quoted ? 0 : (COMMON[token.text.toLowerCase()] as { bit: number } | undefined)?.bit ?? 0;
        return flags;
    }
    const hasItems = Object.values(entry.words).some(word => word.kind === "item");
    for (let at = 0; at < tokens.length;) {
        const found = phraseAt(tokens, at, entry.words) ?? phraseAt(tokens, at, COMMON);
        if (!found) {
            const { plain } = entry;
            if (!plain || flags & plain.bit) throw new MciError(hasItems ? MCIERR_BAD_CONSTANT : MCIERR_UNRECOGNIZED_KEYWORD);
            flags |= plain.bit;
            block.set(plain.slot, tokens[at++].text);
            continue;
        }
        const { word } = found;
        at += found.size;
        if (flags & word.bit) {
            throw new MciError(word.kind === "item" || word.kind === "choice" ? MCIERR_FLAGS_NOT_COMPATIBLE : MCIERR_DUPLICATE_FLAGS);
        }
        flags |= word.bit;
        switch (word.kind) {
            case "item":
                block.set(word.slot, word.value);
                break;
            case "integer":
                block.set(word.slot, parseMciInteger(tokens[at++]?.text));
                break;
            case "string":
                if (at >= tokens.length) throw new MciError(MCIERR_MISSING_STRING_ARGUMENT);
                block.set(word.slot, tokens[at++].text);
                break;
            case "rect":
                for (let i = 0; i < 4; i++) block.set(word.slot + i, parseMciInteger(tokens[at++]?.text));
                break;
            case "choice": {
                if (at >= tokens.length) throw new MciError(MCIERR_NO_INTEGER);
                const named = phraseAt(tokens, at, word.values);
                if (!named && !/^\d/.test(tokens[at].text)) throw new MciError(MCIERR_BAD_CONSTANT);
                block.set(word.slot, named ? named.word : parseMciInteger(tokens[at].text));
                at += named?.size ?? 1;
                break;
            }
        }
    }
    return flags >>> 0;
}

/** Texts of mciGetErrorString. */
// @transient(constant table)
const ERROR_TEXTS: Readonly<Record<number, string>> = {
    0: "The specified command was carried out.",
    257: "The MCI device ID is not valid. Use the ID that opening the device returned.",
    259: "The driver does not know the parameter of this command.",
    261: "The driver does not know this command.",
    262: "The device has a hardware problem. Check that it works, or ask its manufacturer.",
    263: "The specified device is not open or MCI does not know it.",
    264: "There is not enough memory for this command.",
    265: "The device name is already used by this application. Use another alias.",
    266: "The device driver could not be loaded.",
    267: "No command was specified.",
    268: "The result is too long for the return buffer. Use a larger one.",
    269: "The command needs a text parameter.",
    270: "The parameter is not a valid integer.",
    271: "The device driver returned a value of an invalid type.",
    272: "The device driver has a problem.",
    273: "The command needs a parameter.",
    274: "The MCI device does not support this command.",
    275: "The file cannot be found. Check that its path and name are correct.",
    276: "The device driver is not ready.",
    277: "A problem occurred while MCI was being initialized.",
    278: "The device driver has a problem and was closed. The error is not known.",
    279: "The command cannot be used with \"all\" as the device name.",
    280: "Several devices returned errors. Send the command to each device to see them.",
    281: "The device type cannot be told from the file name extension.",
    282: "The parameter is out of range for this command.",
    284: "The parameters cannot be used together.",
    286: "The file was not saved. Check that there is enough disk space.",
    287: "The device is not installed, or its name is not a device type.",
    288: "The device is being closed. Try again in a few seconds.",
    289: "The alias is already used by this application. Use another one.",
    290: "The parameter is not valid for this command.",
    291: "The device driver is in use. Use \"shareable\" with each open command to share it.",
    292: "The command needs an alias or the name of a file, driver or device.",
    293: "The time format is not valid.",
    294: "A closing quotation mark is missing.",
    295: "A parameter or value was specified twice.",
    296: "The file cannot be played on this MCI device. It may be damaged or have the wrong format.",
    297: "A null parameter block was passed to MCI.",
    298: "A file without a name cannot be saved. Specify a file name.",
    299: "The \"new\" parameter needs an alias.",
    300: "The \"notify\" flag cannot be used with a device that is opened automatically.",
    301: "A file name cannot be used with this device.",
    302: "The commands cannot be carried out in this order.",
    303: "The command cannot be used with a device that was opened automatically until it is closed.",
    304: "The file name is not valid.",
    305: "Extra characters follow a quoted text.",
    306: "The device is not installed on this system.",
    307: "The file or MCI device cannot be accessed. Try another directory, or restart the computer.",
    308: "The file or MCI device cannot be accessed because the application cannot change directories.",
    309: "The file or MCI device cannot be accessed because the application cannot change drives.",
    310: "The device or driver name is longer than 79 characters.",
    311: "The device or driver name is longer than 69 characters.",
    312: "The command needs an integer parameter.",
    320: "All wave devices that can play files in this format are in use.",
    321: "The wave device for playback is in use.",
    322: "All wave devices that can record files in this format are in use.",
    323: "The wave device for recording is in use.",
    324: "Any compatible wave device can be used for playback.",
    325: "Any compatible wave device can be used for recording.",
    326: "No wave device is installed that can play files in this format.",
    327: "The wave device for playback does not know this format.",
    328: "No wave device is installed that can record files in this format.",
    329: "The wave device for recording does not know this format.",
    336: "Song pointer and SMPTE time formats cannot be used together.",
    337: "The MIDI device is in use.",
    338: "The MIDI device is not installed on this system.",
    339: "The MIDI map refers to a device that is not installed.",
    340: "An error occurred with the specified port.",
    341: "All multimedia timers are in use by other applications.",
    342: "No MIDI port is specified.",
    343: "No MIDI devices are installed on this system.",
    346: "There is no display window.",
    347: "The window could not be created or used.",
    348: "The file cannot be read. Check that it exists, or check the disk or network connection.",
    349: "The file cannot be written. Check the disk space or the network connection.",
};

export function mciErrorText(error: number): string | null {
    return ERROR_TEXTS[error] ?? null;
}
