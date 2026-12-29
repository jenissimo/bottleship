export interface DisplayMode {
    readonly width: number;
    readonly height: number;
    readonly refreshRate: number;
}

/** The client area of a window. */
export interface Area {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}

/** What DXGI needs of the desktop, which has one monitor. */
export interface Screen {
    /** The HMONITOR and the device name that the rest of WinAPI has for it. */
    readonly monitor: number;
    readonly name: string;
    mode(): DisplayMode;
    /** All that the monitor can show, in any order. The same one can come more than once. */
    modes(): readonly DisplayMode[];
    setMode(mode: DisplayMode): void;
    clientArea(window: number): Area | undefined;
    /** The window learns of another size with WM_SIZE. */
    place(window: number, area: Area): void;
    /** Shows the window, with a client area as large as the screen. */
    cover(window: number): void;
    /** Resolves when the monitor starts another picture. */
    refresh(): Promise<void>;
}

/** From the smallest to the largest. */
export function modeList(screen: Screen): DisplayMode[] {
    const found = new Map([screen.mode(), ...screen.modes()].map(mode => [`${mode.width}x${mode.height}@${mode.refreshRate}`, mode]));
    return [...found.values()].sort((a, b) => a.width - b.width || a.height - b.height || a.refreshRate - b.refreshRate);
}

/** The mode nearest in size and, among those, in refresh rate. What is 0 is as in the current mode. */
export function closestMode(screen: Screen, wanted: DisplayMode): DisplayMode {
    const current = screen.mode();
    const width = wanted.width || current.width, height = wanted.height || current.height, rate = wanted.refreshRate || current.refreshRate;
    const distance = (mode: DisplayMode) => (mode.width - width) ** 2 + (mode.height - height) ** 2;
    return modeList(screen).reduce((best, mode) =>
        (distance(mode) - distance(best) || Math.abs(mode.refreshRate - rate) - Math.abs(best.refreshRate - rate)) < 0 ? mode : best);
}
