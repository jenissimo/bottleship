import type { Area, DisplayMode, Screen } from "../../../src/worker/winapi/d3d1x/screen";

/** A desktop for DXGI. `windows` has the client areas, and `calls` what has happened to the screen. */
export function fakeScreen(windows: Record<number, Area> = {}, desktop: DisplayMode = { width: 1280, height: 720, refreshRate: 60 }) {
    const calls: string[] = [];
    const modes: DisplayMode[] = [[1024, 768, 60], [640, 480, 60], [800, 600, 75], [800, 600, 60], [640, 480, 60]].map(
        ([width, height, refreshRate]) => ({ width: width!, height: height!, refreshRate: refreshRate! }));
    let mode = desktop;
    const screen: Screen = {
        monitor: 0x77, name: "\\\\.\\DISPLAY9",
        mode: () => mode,
        modes: () => [...modes, desktop],
        setMode(next) {
            mode = next;
            calls.push(`mode ${next.width}x${next.height}@${next.refreshRate}`);
        },
        clientArea: window => windows[window],
        place(window, area) {
            windows[window] = area;
            calls.push(`place ${area.x},${area.y} ${area.width}x${area.height}`);
        },
        cover(window) {
            windows[window] = { x: 0, y: 0, width: mode.width, height: mode.height };
            calls.push(`cover ${mode.width}x${mode.height}`);
        },
        refresh: () => Promise.resolve(),
    };
    return { screen, windows, calls };
}
