import { EmulatorConfig } from "../../core/emulator-config-manager";
import { framePacer } from "../../core/frame-pacer";
import { System } from "../../core/system";
import { PRIMARY_DEVICE_NAME, PRIMARY_HMONITOR } from "../../modules/user32/monitor";
import { getCurrentScreenMode, getDisplayModes, normalizeRefreshRate } from "../../modules/user32/system";
import { deviceWindowClientArea, placeDeviceWindow, resizeFullscreenWindowToMode } from "../../runtime/windowing/fullscreen-window";
import type { Screen } from "./screen";

/** The desktop of the emulator, for programs of both ABIs. */
export const hostScreen: Screen = {
    monitor: PRIMARY_HMONITOR,
    name: PRIMARY_DEVICE_NAME,
    mode: getCurrentScreenMode,
    modes() {
        // The desktop can have a size that the bundle does not list.
        const { width, height, refreshRate } = EmulatorConfig.getInstance().screenResolution;
        return [...getDisplayModes(), { width, height, refreshRate: normalizeRefreshRate(refreshRate) }];
    },
    setMode: ({ width, height, refreshRate }) => System.getInstance().requestHostResize(width, height, { modeSet: true, refreshRate }),
    clientArea: window => deviceWindowClientArea(window) ?? undefined,
    place: (window, { x, y, width, height }) => placeDeviceWindow(window, x, y, width, height),
    cover(window) {
        const { width, height } = getCurrentScreenMode();
        resizeFullscreenWindowToMode(window, width, height, "IDXGISwapChain");
    },
    refresh: () => framePacer.waitForRefresh(),
};
