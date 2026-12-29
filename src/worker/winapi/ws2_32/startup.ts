/** WSAStartup, WSACleanup and the last error, which is that of kernel32. */
import { WSA } from "../../modules/wsa-network";
import { writeText, type SharedExports } from "../guest";
import type { SocketGuest } from "./socket-guest";

const HIGHEST = 0x0202, VERSION_NOT_SUPPORTED = 10092;

/**
 * How often the program has called WSAStartup. wsock32 forwards to ws2_32 on Windows, so a startup made
 * through either DLL is one count, and the last WSACleanup through either ends it.
 */
export class WsaStartupCount {
    private count = 0;
    private negotiatedVersion = HIGHEST;
    constructor(private readonly onFinalCleanup?: () => void) {}
    get version(): number { return this.negotiatedVersion; }
    get started(): boolean { return this.count > 0; }

    startup(version = HIGHEST): void {
        const current = this.negotiatedVersion;
        if (!this.count || (version & 255) < (current & 255) || ((version & 255) === (current & 255) && (version >>> 8) < (current >>> 8))) this.negotiatedVersion = version;
        this.count++;
    }

    /** False when there is no startup left to undo. */
    cleanup(): boolean {
        if (this.count === 0) return false;
        this.count--;
        if (this.count === 0) { this.negotiatedVersion = HIGHEST; this.onFinalCleanup?.(); }
        return true;
    }

    reset(): void {
        this.count = 0; this.negotiatedVersion = HIGHEST;
    }

    captureState(): { startups: number; version: number } {
        return { startups: this.count, version: this.negotiatedVersion };
    }

    restoreState(startups: number, version: number): void {
        this.count = startups; this.negotiatedVersion = version;
    }
}

/** WSADATA. On Win64 its two texts come last. */
const WSADATA = {
    4: { description: 4, status: 261, sockets: 390, datagram: 392, size: 400 },
    8: { description: 16, status: 273, sockets: 4, datagram: 6, size: 408 },
} as const;

/** The requested version, or the highest one below it. */
function negotiate(requested: number): number {
    const major = requested & 0xff, minor = requested >>> 8 & 0xff;
    return major === 1 || major === 2 ? major | Math.min(minor, major) << 8 : HIGHEST;
}

/** Fails with its result, because there is no WinSock yet that could keep the error. */
function startup(guest: SocketGuest, requested: number, data: number): number {
    const { memory } = guest, major = requested & 0xff, version = negotiate(requested), layout = WSADATA[memory.pointerSize];
    const admitted = data !== 0 && memory.writable(data, layout.size);
    if (admitted) {
        const to = memory.data();
        to.setUint16(data, version, true);
        to.setUint16(data + 2, HIGHEST, true);
        // Only a program of version 1 is told of limits. lpVendorInfo stays as it was.
        to.setUint16(data + layout.sockets, major === 1 ? 32767 : 0, true);
        to.setUint16(data + layout.datagram, major === 1 ? 65467 : 0, true);
        writeText(memory, data + layout.description, 257, "BottleShip virtual LAN", false);
        writeText(memory, data + layout.status, 129, "Running", false);
    }
    if (!major) return VERSION_NOT_SUPPORTED;
    if (!admitted) return WSA.EFAULT;
    guest.startups.startup(version);
    guest.reporter()(0);
    return 0;
}

function cleanup(guest: SocketGuest): number {
    const done = guest.startups.cleanup();
    guest.reporter()(done ? 0 : WSA.NOTINITIALISED);
    return done ? 0 : -1;
}

export const STARTUP_EXPORTS: SharedExports<SocketGuest> = {
    WSAStartup: ["up:i", startup], WSACleanup: [":i", cleanup],
    WSAGetLastError: [":i", ({ kernel }) => kernel.getLastError()],
    WSASetLastError: ["u:i", ({ kernel }, error) => { kernel.setLastError(error); return 0; }],
};
