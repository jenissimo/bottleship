/** The versions of Windows that a bundle can report, by the names that `--os` takes. */
export interface OsVersion {
    readonly major: number;
    readonly minor: number;
    readonly build: number;
    readonly platformId: number;
}

export const OS_PRESETS: Readonly<Record<string, OsVersion>> = {
    win95: { major: 4, minor: 0, build: 950, platformId: 1 },
    win98: { major: 4, minor: 10, build: 2222, platformId: 1 },
    winnt: { major: 4, minor: 0, build: 1381, platformId: 2 },
    win2k: { major: 5, minor: 0, build: 2195, platformId: 2 },
    winxp: { major: 5, minor: 1, build: 2600, platformId: 2 },
    vista: { major: 6, minor: 0, build: 6002, platformId: 2 },
    win7: { major: 6, minor: 1, build: 7601, platformId: 2 },
};

export const OS_LABELS: Readonly<Record<string, string>> = {
    win95: "Windows 95", win98: "Windows 98", winnt: "Windows NT 4.0", win2k: "Windows 2000", winxp: "Windows XP", vista: "Windows Vista", win7: "Windows 7",
};

/** The preset of an osVersion, whatever its build. */
export const osPresetOf = (version?: Partial<OsVersion>): string | undefined => version && Object.keys(OS_PRESETS).find(name => {
    const { major, minor, platformId } = OS_PRESETS[name]!;
    return major === version.major && minor === version.minor && platformId === (version.platformId ?? platformId);
});
