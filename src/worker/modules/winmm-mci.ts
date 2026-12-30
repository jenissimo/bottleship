/**
 * MCI, the command interface of winmm: the open devices with their names, the commands that MCI
 * answers itself, and what every driver has in common, notifications and waiting. A device type
 * is a driver of its own (winmm-mci-*.ts), and a command string becomes the message that a
 * program gives to mciSendCommand.
 */
import type { ThunkImplementation, ThunkResult } from "../core/thunking/thunk-dispatcher";
import { markRestartable } from "../core/thunking/restartable";
import { Logger, LogCategory } from "../core/logger";
import { Marshaler } from "../core/memory/marshaler";
import { Mem } from "../core/memory/mem-accessor";
import { System } from "../core/system";
import { TimeService } from "../runtime/time";
import { reportSoundFailure } from "../core/audio/host-audio";
import { virtualCd } from "../core/audio/virtual-cd";
import { readMediaFile, readMediaFileSync } from "./winmm-sound-files";
import { MciSoundDriver, WAVE_AUDIO_TYPE } from "./winmm-mci-audio";
import { CD_AUDIO_TYPE } from "./winmm-mci-cdaudio";
import { SEQUENCER_TYPE } from "./winmm-mci-sequencer";
import { AVI_VIDEO_TYPE, MPEG_VIDEO_TYPE } from "./winmm-mci-video";
import { MciStringBlock, isMciMessage, mciErrorText, mciVerb, parseMciWords, splitMciCommand, type MciToken } from "./winmm-mci-strings";
import {
    MCI_BREAK, MCI_BREAK_HWND, MCI_BREAK_KEY, MCI_BREAK_OFF, MCI_CLOSE, MCI_DEVTYPE_CD_AUDIO, MCI_DEVTYPE_DIGITAL_VIDEO,
    MCI_DEVTYPE_SEQUENCER, MCI_DEVTYPE_WAVEFORM_AUDIO, MCI_FROM, MCI_GETDEVCAPS, MCI_INFO, MCI_INFO_PRODUCT, MCI_NOTIFY,
    MCI_NOTIFY_ABORTED, MCI_NOTIFY_SUCCESSFUL, MCI_NOTIFY_SUPERSEDED, MCI_OPEN, MCI_OPEN_ALIAS, MCI_OPEN_ELEMENT,
    MCI_OPEN_SHAREABLE, MCI_OPEN_TYPE, MCI_OPEN_TYPE_ID, MCI_PLAY, MCI_STATUS, MCI_STATUS_ITEM, MCI_SYSINFO,
    MCI_SYSINFO_INSTALLNAME, MCI_SYSINFO_NAME, MCI_SYSINFO_OPEN, MCI_SYSINFO_QUANTITY, MCI_TEST, MCI_TO, MCI_WAIT, MCI_WHERE,
    MCIERR_CANNOT_USE_ALL, MCIERR_DEVICE_OPEN, MCIERR_DEVICE_TYPE_REQUIRED, MCIERR_DUPLICATE_ALIAS, MCIERR_FILE_NOT_FOUND,
    MCIERR_FLAGS_NOT_COMPATIBLE, MCIERR_INTERNAL, MCIERR_INVALID_DEVICE_ID, MCIERR_INVALID_DEVICE_NAME,
    MCIERR_MISSING_COMMAND_STRING, MCIERR_MISSING_DEVICE_NAME, MCIERR_MISSING_PARAMETER, MCIERR_MULTIPLE,
    MCIERR_MUST_USE_SHAREABLE, MCIERR_NEW_REQUIRES_ALIAS, MCIERR_NOTIFY_ON_AUTO_OPEN, MCIERR_NULL_PARAMETER_BLOCK,
    MCIERR_OUTOFRANGE, MCIERR_PARAM_OVERFLOW, MCIERR_UNRECOGNIZED_COMMAND, MCIERR_UNSUPPORTED_FUNCTION, MciError, MciPending,
    type MciBlock, type MciDriver, type MciFile, type MciHost, type MciOpenWindow, type MciReply, type MciType,
} from "./winmm-mci-device";

const MM_MCINOTIFY = 0x03b9;
const VK_CANCEL = 0x03;
const ALL_DEVICES = 0xffffffff;
const ALL = "all";
const POLL_MS = 16;
const ARGUMENT_BYTES = 16;

/** The installed drivers, in the order in which SYSINFO names them. */
// @transient(constant table)
const TYPES: readonly MciType[] = [AVI_VIDEO_TYPE, CD_AUDIO_TYPE, MPEG_VIDEO_TYPE, SEQUENCER_TYPE, WAVE_AUDIO_TYPE];

/** The names that SYSINFO takes for a kind of device, installed or not. */
// @transient(constant table)
const STANDARD_TYPES: Readonly<Record<string, number>> = {
    vcr: 513, videodisc: 514, overlay: 515, cdaudio: MCI_DEVTYPE_CD_AUDIO, dat: 517, scanner: 518, animation: 519,
    digitalvideo: MCI_DEVTYPE_DIGITAL_VIDEO, other: 521, waveaudio: MCI_DEVTYPE_WAVEFORM_AUDIO, sequencer: MCI_DEVTYPE_SEQUENCER,
};

/** The [MCI Extensions] table Windows ships: the type a file opens with when none is named. */
// @transient(constant table)
const EXTENSIONS: Readonly<Record<string, string>> = {
    avi: "avivideo",
    cda: "cdaudio",
    mid: "sequencer", midi: "sequencer", rmi: "sequencer",
    wav: "waveaudio",
    aif: "mpegvideo", aifc: "mpegvideo", aiff: "mpegvideo", au: "mpegvideo", snd: "mpegvideo",
    mp2: "mpegvideo", mp3: "mpegvideo", mpa: "mpegvideo", wma: "mpegvideo",
    asf: "mpegvideo", m1v: "mpegvideo", mp2v: "mpegvideo", mpe: "mpegvideo", mpeg: "mpegvideo",
    mpg: "mpegvideo", mpv2: "mpegvideo", wm: "mpegvideo", wmv: "mpegvideo",
};

const typeNamed = (name: string): MciType | undefined => TYPES.find(type => type.name.toLowerCase() === name.toLowerCase());

function typeOfFile(name: string): MciType {
    const type = typeNamed(EXTENSIONS[/\.([^.\\/]*)$/.exec(name)?.[1].toLowerCase() ?? ""] ?? "");
    if (!type) throw new MciError(MCIERR_INVALID_DEVICE_NAME);
    return type;
}

function mediaPath(name: string): string | null {
    const vfs = System.getInstance().fileSystem;
    const rom = vfs.resolveRomMediaPath(name);
    if (rom) return rom;
    const path = /^[A-Z]:/i.test(name) ? `C:${name.slice(2).replace(/\//g, "\\")}` : vfs.resolvePath(name.replace(/\\/g, "/"));
    return vfs.getFileSize(path) > 0 ? path : null;
}

interface MciNotification {
    hwnd: number;
    /** End of the play that it belongs to, null for the end of the file. */
    to: number | null;
}

/** The last PLAY of a device. */
interface MciTurn {
    waiting: boolean;
    /** The driver is still in the command, so an end that it reports comes after the answer. */
    starting: boolean;
    ended: number | null;
}

interface MciDevice {
    readonly id: number;
    readonly name: string;
    readonly type: MciType;
    readonly element: string;
    readonly driver: MciDriver;
    /** Opened by a command string that named a file: closes itself after its play. */
    readonly auto: boolean;
    readonly shareable: boolean;
    readonly creator: number;
    breakKey: number;
    breakHwnd: number;
    notify?: MciNotification;
    turn?: MciTurn;
    yieldProc?: { address: number; data: number };
}

interface MciOpening {
    type: MciType;
    /** Null for a device without a file, empty for a file to be recorded. */
    element: string | null;
    name: string;
    alias: boolean;
    shareable: boolean;
    window: MciOpenWindow;
    auto?: boolean;
}

/** A device opened by its type alone can only say what it is. */
class IdleDriver implements MciDriver {
    readonly mode = "stopped";
    readonly hasPlay = false;

    constructor(private readonly product: string) {}

    command(message: number, flags: number): MciReply {
        if (message === MCI_INFO && flags & MCI_INFO_PRODUCT) return { text: this.product };
        throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
    }

    close(): void {}
}

/** The structure of mciSendCommand. A pointer is only looked at for a field that the flags name. */
class MciGuestBlock implements MciBlock {
    constructor(private readonly address: number, private readonly readText: (address: number) => string) {}

    get callback(): number {
        return this.address ? this.read(-1) : 0;
    }

    read(slot: number): number {
        const value = this.address ? Mem.readUint32(this.address + 4 + slot * 4) : null;
        if (value === null) throw new MciError(MCIERR_NULL_PARAMETER_BLOCK);
        return value;
    }

    text(slot: number): string {
        const address = this.read(slot);
        return address ? this.readText(address) : "";
    }

    write(slot: number, value: number): void {
        if (!this.address || !Mem.writeUint32(this.address + 4 + slot * 4, value >>> 0)) throw new MciError(MCIERR_NULL_PARAMETER_BLOCK);
    }
}

type MciAnswer = MciReply | void | Promise<void>;

/** The two spellings of the text functions. */
interface MciText {
    read(mem: Uint8Array, address: number): string;
    write(mem: Uint8Array, address: number, value: string, size: number): void;
}

// @transient(constant table)
const ANSI: MciText = {
    read: (mem, address) => Marshaler.readString(mem, address),
    write: (mem, address, value, size) => { Marshaler.writeString(mem, address, value, size); },
};

// @transient(constant table)
const WIDE: MciText = {
    read: (mem, address) => Marshaler.readWideString(mem, address),
    write: (mem, address, value, size) => { Marshaler.writeWideString(mem, address, value, size); },
};

export class WinmmMci {
    private readonly devices = new Map<number, MciDevice>();
    /** Files that an OPEN has waited for, null for one that cannot be read. */
    private readonly prefetched = new Map<string, Uint8Array | null>();

    // ==================== devices ====================

    openDeviceCount(): number {
        return this.devices.size;
    }

    /** Device id behind an alias or element name, 0 when none is open. */
    deviceIdOf(name: string): number {
        return this.find(name)?.id ?? 0;
    }

    private find(name: string): MciDevice | undefined {
        const key = name.toLowerCase();
        for (const device of this.devices.values()) if (device.name.toLowerCase() === key) return device;
        return undefined;
    }

    private device(id: number): MciDevice {
        const device = this.devices.get(id);
        if (!device) throw new MciError(MCIERR_INVALID_DEVICE_ID);
        return device;
    }

    private open(opening: MciOpening, mayWait: boolean): MciDevice {
        const { type, element, name } = opening;
        if (this.find(name) || name.toLowerCase() === ALL) throw new MciError(opening.alias ? MCIERR_DUPLICATE_ALIAS : MCIERR_DEVICE_OPEN);
        if (opening.shareable && !type.shareable) throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        if (type.single && [...this.devices.values()].some(other => other.type === type && !(other.shareable && opening.shareable))) {
            throw new MciError(MCIERR_MUST_USE_SHAREABLE);
        }
        let id = 1;
        while (this.devices.has(id)) id++;
        const host: MciHost = {
            ended: (status) => {
                const device = this.devices.get(id);
                if (device?.driver !== driver) return;
                if (device.turn?.starting) device.turn.ended = status;
                else this.playEnded(device, status);
            },
            get awaited() { return turnOf()?.waiting ?? false; },
        };
        const turnOf = (): MciTurn | undefined => this.devices.get(id)?.turn;
        const driver = this.openDriver(opening, host, mayWait);
        const device: MciDevice = {
            id, name, type, element: element ?? "", driver, auto: opening.auto ?? false, shareable: opening.shareable,
            creator: System.getInstance().scheduler?.getCurrentThreadId() ?? 0, breakKey: VK_CANCEL, breakHwnd: 0,
        };
        this.devices.set(id, device);
        Logger.log(LogCategory.SYSTEM, `MCI open: ${this.describe(device)}`);
        return device;
    }

    private openDriver({ type, element, window }: MciOpening, host: MciHost, mayWait: boolean): MciDriver {
        if (type.single || element === "") return type.open(null, host, window, mayWait);
        if (element === null) return new IdleDriver(type.product);
        let path: string | null = null;
        let bytes: Uint8Array | null | undefined;
        try {
            path = mediaPath(element);
            if (path) bytes = this.prefetched.get(path);
            if (path && bytes === undefined) {
                bytes = readMediaFileSync(path);
                // A newly written file may be visible before the synchronous reader can read it.
                if (!bytes && mayWait) {
                    const waited = path;
                    throw new MciPending(readMediaFile(waited).then(read => { this.prefetched.set(waited, read); }));
                }
            }
            if (!path || !bytes) throw new MciError(MCIERR_FILE_NOT_FOUND);
            const file: MciFile = { name: element, path, bytes };
            const driver = type.open(file, host, window, mayWait);
            this.prefetched.delete(path);
            return driver;
        } catch (e) {
            if (e instanceof MciPending) {
                if (path && bytes) this.prefetched.set(path, bytes);
            } else {
                if (path) this.prefetched.delete(path);
                if (e instanceof MciError) reportSoundFailure({ api: "MCI", name: element }, `open failed: MCI error ${e.code}`);
            }
            throw e;
        }
    }

    private close(device: MciDevice): void {
        this.devices.delete(device.id);
        device.turn = undefined;
        this.settle(device, MCI_NOTIFY_ABORTED);
        device.driver.close();
    }

    private describe(device: MciDevice): string {
        return `id=${device.id} type=${device.type.name} name="${device.name}" element="${device.element}"`;
    }

    // ==================== notifications ====================

    private post(device: MciDevice, hwnd: number, status: number): void {
        if (!hwnd) return;
        Logger.log(LogCategory.SYSTEM, `MCI notify: ${this.describe(device)} hwnd=0x${hwnd.toString(16)} status=${status}`);
        const system = System.getInstance();
        system.windowManager.postMessage(hwnd, MM_MCINOTIFY, status, device.id);
        system.scheduler.wakeMessageWaiters();
    }

    private settle(device: MciDevice, status: number): void {
        const { notify } = device;
        device.notify = undefined;
        if (notify) this.post(device, notify.hwnd, status);
    }

    private playEnded(device: MciDevice, status: number): void {
        this.settle(device, status);
        if (device.auto) this.close(device);
    }

    // ==================== commands ====================

    private send(device: MciDevice, message: number, flags: number, block: MciBlock): MciAnswer {
        const { driver } = device;
        const testing = (flags & MCI_TEST) !== 0 && device.type.id === MCI_DEVTYPE_DIGITAL_VIDEO;
        if (message === MCI_BREAK) return this.setBreak(device, flags, block, testing);
        const hwnd = flags & MCI_NOTIFY ? block.callback : 0;
        if (message === MCI_PLAY && !testing) return this.play(device, flags, block, hwnd);
        let reply: MciAnswer = undefined;
        if (message === MCI_CLOSE) {
            this.close(device);
        } else {
            reply = message === MCI_GETDEVCAPS ? this.capability(device.type, flags, block) : driver.command(message, flags, block);
            if (!driver.hasPlay) this.settle(device, MCI_NOTIFY_ABORTED);
        }
        if (flags & MCI_NOTIFY) {
            this.settle(device, MCI_NOTIFY_SUPERSEDED);
            this.post(device, hwnd, MCI_NOTIFY_SUCCESSFUL);
        }
        if (device.auto && !driver.hasPlay && this.devices.get(device.id) === device) this.close(device);
        return reply;
    }

    private play(device: MciDevice, flags: number, block: MciBlock, hwnd: number): void | Promise<void> {
        const { driver, notify: old, turn: before } = device;
        const to = flags & MCI_TO ? block.read(1) : null;
        const turn: MciTurn = { waiting: (flags & MCI_WAIT) !== 0, starting: true, ended: null };
        device.turn = turn;
        let started: MciAnswer;
        try {
            started = driver.command(MCI_PLAY, flags, block);
        } catch (e) {
            device.turn = before;
            throw e;
        }
        turn.starting = false;
        // A play from another place or to another end is a new one. Any other goes on with the
        // old play, and its notification with it.
        const replaced = old !== undefined && ((flags & MCI_FROM) !== 0 || to !== old.to);
        if (replaced || flags & MCI_NOTIFY) this.settle(device, replaced ? MCI_NOTIFY_ABORTED : MCI_NOTIFY_SUPERSEDED);
        if (flags & MCI_NOTIFY) device.notify = { hwnd, to };
        if (turn.ended !== null) this.playEnded(device, turn.ended);
        if (driver.mode !== "playing") return;
        if (turn.waiting) return this.untilPlayed(device, turn);
        return started instanceof Promise ? started : undefined;
    }

    /** Parks the caller of MCI_WAIT until the play is over or the break key is pressed. */
    private untilPlayed(device: MciDevice, turn: MciTurn): Promise<void> {
        const time = TimeService.getInstance();
        const { inputManager, windowManager } = System.getInstance();
        return new Promise((resolve) => {
            let lastPollMs = performance.now(), lastKey = 0, held = false;
            const release = (): void => {
                turn.waiting = false;
                resolve();
            };
            const poll = (): void => {
                if (device.turn !== turn || device.driver.mode !== "playing") return release();
                // The clocks of the guest go on while its thread is parked.
                const now = performance.now(), dt = now - lastPollMs;
                lastPollMs = now;
                if (dt > 0) time.advanceVirtualTime(dt);
                // A key that was already down when the wait began, or when the window got the
                // focus back, belongs to something else.
                const key = device.breakHwnd && device.breakHwnd !== windowManager.getFocusHwnd() ? 0 : device.breakKey;
                if (key) {
                    const down = inputManager.readKeyLevelFromSab(key);
                    const pressed = inputManager.consumeKeyPressedSince(key);
                    // Only the caller is released: the play goes on and still notifies.
                    if (key === lastKey && (pressed || (down && !held))) return release();
                    held = down;
                }
                lastKey = key;
                setTimeout(poll, POLL_MS);
            };
            poll();
        });
    }

    private setBreak(device: MciDevice, flags: number, block: MciBlock, testing: boolean): void {
        if (!(flags & (MCI_BREAK_KEY | MCI_BREAK_OFF))) throw new MciError(MCIERR_MISSING_PARAMETER);
        if (flags & MCI_BREAK_OFF && flags & (MCI_BREAK_KEY | MCI_BREAK_HWND)) throw new MciError(MCIERR_FLAGS_NOT_COMPATIBLE);
        const key = flags & MCI_BREAK_KEY ? block.read(0) : 0, window = flags & MCI_BREAK_HWND ? block.read(1) : 0;
        const hwnd = flags & MCI_NOTIFY ? block.callback : 0;
        if (testing) return;
        device.breakKey = key & 0xff;
        device.breakHwnd = window;
        // The driver does not see this command, so the notification of a play stays.
        this.post(device, hwnd, MCI_NOTIFY_SUCCESSFUL);
    }

    private capability(type: MciType, flags: number, block: MciBlock): MciReply {
        if (!(flags & MCI_STATUS_ITEM)) throw new MciError(MCIERR_MISSING_PARAMETER);
        const reply = type.capability(block.read(1));
        if (!reply) throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        return reply;
    }

    /** `typeId` 0 stands for all types. */
    private sysinfo(typeId: number, flags: number, number: number): MciReply {
        const types = TYPES.filter(type => !typeId || type.id === typeId && typeId !== MCI_DEVTYPE_DIGITAL_VIDEO);
        const names = flags & MCI_SYSINFO_OPEN
            ? [...this.devices.values()].filter(device => !typeId || types.includes(device.type)).map(device => device.name)
            : types.map(type => type.name);
        if (flags & MCI_SYSINFO_QUANTITY) return { value: names.length };
        if (!(flags & MCI_SYSINFO_NAME)) throw new MciError(MCIERR_MISSING_PARAMETER);
        if (number < 1 || number > names.length) throw new MciError(MCIERR_OUTOFRANGE);
        return { text: names[number - 1] };
    }

    // ==================== mciSendString ====================

    private sendString(command: string, callback: number, mayWait: boolean): MciAnswer {
        const [verb, name, ...words] = splitMciCommand(command);
        if (!verb) throw new MciError(MCIERR_MISSING_COMMAND_STRING);
        if (!name?.text) throw new MciError(MCIERR_MISSING_DEVICE_NAME);
        const message = mciVerb(verb.text)?.message;
        if (message === undefined) throw new MciError(MCIERR_UNRECOGNIZED_COMMAND);
        if (message === MCI_OPEN) return this.openWords(name.text, words, callback, mayWait);
        if (message === MCI_SYSINFO) return this.sysinfoString(name.text, words);
        if (name.text.toLowerCase() === ALL) {
            if (message === MCI_STATUS || message === MCI_GETDEVCAPS || message === MCI_INFO || message === MCI_WHERE) {
                throw new MciError(MCIERR_CANNOT_USE_ALL);
            }
            return this.sendAll(device => this.sendWords(device, verb.text, words, callback));
        }
        const device = this.find(name.text);
        if (device) return this.sendWords(device, verb.text, words, callback);

        const opening = message === MCI_CLOSE ? null : this.fileOrType(name.text);
        if (!opening) throw new MciError(MCIERR_INVALID_DEVICE_NAME);
        const auto = this.open({ ...opening, auto: true }, mayWait);
        try {
            return this.sendWords(auto, verb.text, words, callback);
        } catch (e) {
            this.close(auto);
            throw e;
        }
    }

    private sendWords(device: MciDevice, verb: string, words: readonly MciToken[], callback: number): MciAnswer {
        const entry = mciVerb(verb, device.type.name);
        if (!entry) throw new MciError(MCIERR_UNRECOGNIZED_COMMAND);
        const block = new MciStringBlock(callback);
        const flags = parseMciWords(entry, words, block);
        if (device.auto && !device.turn && flags & MCI_NOTIFY) throw new MciError(MCIERR_NOTIFY_ON_AUTO_OPEN);
        return this.send(device, entry.message, flags, block);
    }

    /** One error is the answer; several have one of their own. */
    private sendAll(command: (device: MciDevice) => MciAnswer): void | Promise<void> {
        const started: Promise<void>[] = [], errors: number[] = [];
        for (const device of [...this.devices.values()]) {
            try {
                const answer = command(device);
                if (answer instanceof Promise) started.push(answer);
            } catch (e) {
                if (!(e instanceof MciError)) throw e;
                errors.push(e.code);
            }
        }
        if (errors.length) throw new MciError(errors.length > 1 ? MCIERR_MULTIPLE : errors[0]);
        return started.length ? Promise.all(started).then(() => {}) : undefined;
    }

    /** What the name of a command stands for: a type, "type!file", or a file whose extension has a type. */
    private fileOrType(name: string, typeName?: string): MciOpening {
        const usual = { name, alias: false, shareable: false, window: { style: 0, parent: 0 } };
        const alone = typeNamed(name);
        if (alone) return { ...usual, type: alone, element: null };
        if (typeName !== undefined) {
            const type = typeNamed(typeName);
            if (!type) throw new MciError(MCIERR_INVALID_DEVICE_NAME);
            return { ...usual, type, element: name };
        }
        const mark = name.indexOf("!"), type = mark > 0 ? typeNamed(name.slice(0, mark)) : undefined;
        if (!type) return { ...usual, type: typeOfFile(name), element: name };
        const element = name.slice(mark + 1);
        if (!element) throw new MciError(MCIERR_INVALID_DEVICE_NAME);
        return { ...usual, name: element, type, element };
    }

    private openWords(name: string, words: readonly MciToken[], callback: number, mayWait: boolean): MciReply {
        const opening = this.fileOrType(name, this.typeWord(words));
        const { type } = opening;
        const block = new MciStringBlock(0);
        const flags = parseMciWords(mciVerb("open", type.name)!, words, block);
        opening.shareable = (flags & MCI_OPEN_SHAREABLE) !== 0;
        if (type.id === MCI_DEVTYPE_DIGITAL_VIDEO) opening.window = { style: block.read(4), parent: block.read(5) };
        if (flags & MCI_OPEN_ELEMENT) opening.element = block.text(2);
        if (name.toLowerCase() === "new") {
            if (!(flags & MCI_OPEN_ALIAS)) throw new MciError(MCIERR_NEW_REQUIRES_ALIAS);
            opening.element = "";
        }
        if (flags & MCI_OPEN_ALIAS) {
            opening.name = block.text(3);
            opening.alias = true;
        }
        const device = this.open(opening, mayWait);
        if (flags & MCI_NOTIFY) this.post(device, callback, MCI_NOTIFY_SUCCESSFUL);
        return { value: device.id };
    }

    /** The type decides which words an OPEN has, so it is looked for before they are read. */
    private typeWord(words: readonly MciToken[]): string | undefined {
        for (let at = 0; at < words.length; at++) {
            const word = words[at].quoted ? "" : words[at].text.toLowerCase();
            if (word === "type") return words[at + 1]?.text;
            if (word === "alias" || word === "element") at++;
        }
        return undefined;
    }

    private sysinfoString(name: string, words: readonly MciToken[]): MciReply {
        const block = new MciStringBlock(0);
        const flags = parseMciWords(mciVerb("sysinfo")!, words, block);
        const all = name.toLowerCase() === ALL;
        if (flags & MCI_SYSINFO_INSTALLNAME) {
            if (all) throw new MciError(MCIERR_CANNOT_USE_ALL);
            const type = this.find(name)?.type;
            if (!type) throw new MciError(MCIERR_INVALID_DEVICE_NAME);
            return { text: type.name };
        }
        const typeId = all ? 0 : STANDARD_TYPES[name.toLowerCase()];
        if (typeId === undefined && flags & (MCI_SYSINFO_QUANTITY | MCI_SYSINFO_NAME)) throw new MciError(MCIERR_DEVICE_TYPE_REQUIRED);
        return this.sysinfo(typeId ?? 0, flags, block.read(2));
    }

    // ==================== mciSendCommand ====================

    private sendCommand(id: number, message: number, flags: number, block: MciGuestBlock, mayWait: boolean): MciAnswer {
        if (message === MCI_OPEN) {
            block.write(0, 0);
            const device = this.open(this.commandOpening(flags, block), mayWait);
            block.write(0, device.id);
            if (flags & MCI_NOTIFY) this.post(device, block.callback, MCI_NOTIFY_SUCCESSFUL);
            return;
        }
        if (message === MCI_SYSINFO) {
            if (flags & MCI_SYSINFO_INSTALLNAME) return { text: this.device(id).type.name };
            return this.sysinfo(id === ALL_DEVICES ? 0 : block.read(3), flags, flags & MCI_SYSINFO_NAME ? block.read(2) : 0);
        }
        if (id === ALL_DEVICES) return this.sendAll(device => this.send(device, message, flags, block));
        const device = this.device(id);
        if (isMciMessage(message)) return this.send(device, message, flags, block);
    }

    private commandOpening(flags: number, block: MciBlock): MciOpening {
        if (!(flags & (MCI_OPEN_TYPE | MCI_OPEN_ELEMENT))) throw new MciError(MCIERR_MISSING_PARAMETER);
        const element = flags & MCI_OPEN_ELEMENT ? block.text(2) : null;
        let type: MciType | undefined;
        if (!(flags & MCI_OPEN_TYPE)) {
            type = typeOfFile(element!);
        } else if (flags & MCI_OPEN_TYPE_ID) {
            // The high word tells apart several devices of a type.
            const id = block.read(1) & 0xffff;
            type = id === MCI_DEVTYPE_DIGITAL_VIDEO ? undefined : TYPES.find(known => known.id === id);
        } else {
            type = typeNamed(block.text(1));
        }
        if (!type) throw new MciError(MCIERR_INVALID_DEVICE_NAME);
        const alias = (flags & MCI_OPEN_ALIAS) !== 0;
        return {
            type, element, alias,
            name: alias ? block.text(3) : element || type.name,
            shareable: (flags & MCI_OPEN_SHAREABLE) !== 0,
            window: {
                style: flags & 0x10000 && type.id === MCI_DEVTYPE_DIGITAL_VIDEO ? block.read(4) : 0,
                parent: flags & 0x20000 && type.id === MCI_DEVTYPE_DIGITAL_VIDEO ? block.read(5) : 0,
            },
        };
    }

    // ==================== answers ====================

    /** Runs a command and gives its reply to `deliver`, which returns the error number. */
    private answer(
        title: () => string, mayWait: boolean, work: () => MciAnswer, deliver: (reply: MciReply) => number,
    ): number | Promise<ThunkResult> {
        try {
            const reply = work();
            if (reply instanceof Promise) return reply.then(() => ({ value: 0, stackCleanup: ARGUMENT_BYTES }));
            const error = reply ? deliver(reply) : 0;
            Logger.verbose(LogCategory.SYSTEM, `${title()} -> ${reply?.text ?? reply?.value ?? error}`);
            return error;
        } catch (e) {
            if (e instanceof MciPending && mayWait) {
                return markRestartable(e.ready.then(
                    (): ThunkResult => ({ value: 0, reissue: true }),
                    (): ThunkResult => ({ value: MCIERR_INTERNAL, stackCleanup: ARGUMENT_BYTES }),
                ));
            }
            const error = e instanceof MciPending ? MCIERR_FILE_NOT_FOUND : e instanceof MciError ? e.code : null;
            if (error === null) throw e;
            Logger.log(LogCategory.SYSTEM, `${title()} -> MCI error ${error}`);
            return error;
        }
    }

    private static textOf(reply: MciReply): string {
        return reply.text ?? reply.rect?.join(" ") ?? (reply.value === undefined ? "" : String(reply.value));
    }

    /**
     * The string interface for modules of ours: MCIWnd drives its device with the commands that a
     * guest would send. A play that parks its caller is started and not awaited: `status mode` is
     * how such a client follows it.
     */
    executeString(command: string, hwndCallback: number = 0): { error: number; value: string } {
        let value = "";
        const error = this.answer(() => `MCI "${command}"`, false, () => {
            const reply = this.sendString(command, hwndCallback, false);
            if (!(reply instanceof Promise)) return reply;
            reply.catch(e => Logger.error(LogCategory.SYSTEM, `MCI "${command}" failed: ${e}`));
        }, (reply) => {
            value = WinmmMci.textOf(reply);
            return 0;
        });
        return { error: error as number, value };
    }

    private mciSendString(mem: Uint8Array, args: ArrayLike<number>, text: MciText): number | Promise<ThunkResult> {
        const buffer = args[1] >>> 0, size = args[2] >>> 0;
        if (buffer && size) text.write(mem, buffer, "", size);
        if (!args[0]) return MCIERR_MISSING_COMMAND_STRING;
        const command = text.read(mem, args[0]);
        return this.answer(() => `mciSendString "${command}"`, true, () => this.sendString(command, args[3] >>> 0, true), (reply) => {
            if (!buffer || !size) return 0;
            const value = WinmmMci.textOf(reply);
            if (reply.text === undefined && value.length >= size) return MCIERR_PARAM_OVERFLOW;
            text.write(mem, buffer, value, size);
            return 0;
        });
    }

    private mciSendCommand(mem: Uint8Array, args: ArrayLike<number>, text: MciText): number | Promise<ThunkResult> {
        const id = args[0] >>> 0, message = args[1] >>> 0, flags = args[2] >>> 0;
        const block = new MciGuestBlock(args[3] >>> 0, address => text.read(mem, address));
        const title = (): string => `mciSendCommand device=${id} message=0x${message.toString(16)} flags=0x${flags.toString(16)}`;
        return this.answer(title, true, () => this.sendCommand(id, message, flags, block, true), (reply) => {
            const isText = message === MCI_INFO || message === MCI_SYSINFO && reply.text !== undefined;
            if (isText) {
                const buffer = block.read(0), size = block.read(1);
                if (buffer && size) text.write(mem, buffer, reply.text ?? "", size);
            } else if (message === MCI_SYSINFO) {
                if (!Mem.writeUint32(block.read(0), reply.value ?? 0)) return MCIERR_NULL_PARAMETER_BLOCK;
            } else if (reply.rect) {
                reply.rect.forEach((value, slot) => block.write(slot, value));
            } else if (reply.value !== undefined) {
                block.write(0, reply.value);
            }
            return 0;
        });
    }

    private mciGetErrorString(mem: Uint8Array, args: ArrayLike<number>, text: MciText): number {
        const value = mciErrorText(args[0] >>> 0);
        if (value === null || !args[1] || !args[2]) return 0;
        text.write(mem, args[1], value, args[2] >>> 0);
        return 1;
    }

    private mciGetDeviceID(mem: Uint8Array, args: ArrayLike<number>, text: MciText): number {
        const name = args[0] ? text.read(mem, args[0]) : "";
        return name.toLowerCase() === ALL ? ALL_DEVICES : this.deviceIdOf(name);
    }

    registerExports(exports: Record<string, ThunkImplementation>): void {
        for (const [letter, text] of [["A", ANSI], ["W", WIDE]] as const) {
            exports[`mciSendString${letter}`] = (_ctx, mem, args) => this.mciSendString(mem, args, text);
            exports[`mciSendCommand${letter}`] = (_ctx, mem, args) => this.mciSendCommand(mem, args, text);
            exports[`mciGetErrorString${letter}`] = (_ctx, mem, args) => this.mciGetErrorString(mem, args, text);
            exports[`mciGetDeviceID${letter}`] = (_ctx, mem, args) => this.mciGetDeviceID(mem, args, text);
            // Only drivers with elements of their own, which MCI has had none of, have these IDs.
            exports[`mciGetDeviceIDFromElementID${letter}`] = () => 0;
        }
        exports["mciGetCreatorTask"] = (_ctx, _mem, args) => this.devices.get(args[0])?.creator ?? 0;
        // Our waits do not run on the thread of the program, so there is nothing to yield from.
        exports["mciSetYieldProc"] = (_ctx, _mem, args) => {
            const device = this.devices.get(args[0]);
            if (device) device.yieldProc = { address: args[1] >>> 0, data: args[2] >>> 0 };
            return device ? 1 : 0;
        };
        exports["mciGetYieldProc"] = (_ctx, _mem, args) => {
            const proc = this.devices.get(args[0])?.yieldProc;
            if (args[1]) Mem.writeUint32(args[1], proc?.data ?? 0);
            return proc?.address ?? 0;
        };
    }

    // ==================== the host ====================

    private *soundDrivers(): Generator<MciSoundDriver> {
        for (const { driver } of [...this.devices.values()]) if (driver instanceof MciSoundDriver) yield driver;
    }

    handleAudioStarted(id: number): void {
        for (const driver of this.soundDrivers()) driver.handleAudioStarted(id);
    }

    handleAudioPosition(id: number, frames: number): void {
        for (const driver of this.soundDrivers()) driver.handleAudioPosition(id, frames);
    }

    handleAudioEnded(id: number): void {
        for (const driver of this.soundDrivers()) driver.handleAudioEnded(id);
    }

    handleAudioError(id: number, error: string): void {
        for (const driver of this.soundDrivers()) {
            if (driver.handleAudioError(id)) Logger.warn(LogCategory.SYSTEM, `MCI audio failed: ${error}`);
        }
    }

    reset(): void {
        for (const { driver } of this.devices.values()) driver.close();
        this.devices.clear();
        this.prefetched.clear();
        virtualCd().reset();
    }

    /** Diagnostic snapshot for paint-time guest-state logging. */
    formatMciDiagnosticSnapshot(): string {
        const devices = [...this.devices.values()].map(device =>
            `${this.describe(device)} mode=${device.driver.mode} notify=${device.notify ? 1 : 0} waiting=${device.turn?.waiting ? 1 : 0}`);
        return `mci=${devices.length ? `[${devices.join("; ")}]` : "none"} ${virtualCd().formatDiagnosticSnapshot()}`;
    }
}

export function registerWinmmMciExports(exports: Record<string, ThunkImplementation>): WinmmMci {
    const mci = new WinmmMci();
    mci.registerExports(exports);
    return mci;
}
