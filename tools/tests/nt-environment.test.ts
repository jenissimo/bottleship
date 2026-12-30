import { afterAll, expect, test } from "bun:test";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { Process } from "../../src/worker/core/process";
import { ensureTempDirectories } from "../../src/worker/modules/kernel32/file-io-path";
import { CSIDL_APPDATA, CSIDL_LOCAL_APPDATA, specialFolderPath } from "../../src/worker/runtime/filesystem/special-folders";

const config = EmulatorConfig.getInstance() as unknown as { osVersion: { major: number; platformId: number } };
const before = config.osVersion;
afterAll(() => { config.osVersion = before; });

const environment = new Map<string, string>();
function start(major: number, platformId: number) {
    config.osVersion = { ...before, major, platformId };
    Process.prototype.applyOsEnvironment.call({ environment } as unknown as Process);
    return Object.fromEntries(environment);
}

test("a program finds the folders of its settings in the environment, as each Windows has them", () => {
    const xp = start(5, 2);
    expect(xp).toEqual({ OS: "Windows_NT", SYSTEMDRIVE: "C:", PROGRAMFILES: "C:\\Program Files", APPDATA: specialFolderPath(CSIDL_APPDATA)! });
    expect(start(6, 2)).toEqual({ ...xp, LOCALAPPDATA: specialFolderPath(CSIDL_LOCAL_APPDATA)! });
    expect(start(5, 2)).toEqual(xp);
    expect(start(4, 1)).toEqual({});
});

test("those folders exist before the program starts", () => {
    start(6, 2);
    const made: string[] = [];
    ensureTempDirectories(environment, { ensureDirTreeSync: (dir: string) => { made.push(dir); } });
    expect(made).toEqual([specialFolderPath(CSIDL_APPDATA)!, specialFolderPath(CSIDL_LOCAL_APPDATA)!]);
});