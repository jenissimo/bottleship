/**
 * Whether a program gets its own copy of a DLL or our module.
 *
 * What decides is whose library it is, not how much of it our module covers: otherwise a new function
 * of ours moves a game to another library, and nobody notices. Coverage counts only where no rule is
 * known yet. The import table, LoadLibrary and the offline tools all ask here.
 */

import { normalizeDllBaseName, resolveThunkedDllAlias } from "./dll-aliases";
import { findDllRule } from "./dll-rules";

/** What a bundle can ask for: the program's file, our module, or neither. */
export type DllSetting = "own" | "ours" | "absent";

export interface DllRule {
    /** Of the DLL as it is asked for, or of our module for it. */
    readonly names: RegExp;
    /** `covered`: our module if it has all that an image imports, else the file. */
    readonly use: "own" | "ours" | "covered";
    readonly why: string;
    /** Not for a program in the root of a drive, where Windows programs never are. */
    readonly notInRoot?: boolean;
    /** LoadLibrary must not find the file either. */
    readonly hidesFile?: boolean;
}

/** The first that matches counts. */
export const DLL_RULES: readonly DllRule[] = [
    // Of Windows. A copy beside a program is a wrapper, or came with an installer.
    { names: /^(kernel32|kernelbase|ntdll|user32|gdi32|advapi32)$/, use: "ours", why: "it needs the Windows kernel" },
    { names: /^(ddraw|d3d8|d3d9|d3d10|d3d10_1|d3d11|dxgi|dsound|dinput|dinput8|opengl32|glide2x|glide3x|winmm|wsock32|ws2_32|xinput\w+|x3daudio\w+|xaudio\w+|setupapi|cfgmgr32|hid)$/,
        use: "ours", why: "it needs a driver" },
    { names: /^(dbghelp|imagehlp|psapi|version)$/, use: "ours", why: "it reads the modules of the process, and ours are no files" },

    // Of the program, but ours is faster.
    { names: /^(binkw32|smackw32|lgvid)$/, use: "ours", why: "a call decodes a whole frame, and the host does that faster", hidesFile: true },
    { names: /^d3dx9$/, use: "ours", why: "its shaders and textures go to our Direct3D", hidesFile: true },

    // Of the program, and its own works in 19 of the 22 games tried. Its usual address is taken here, and the patched
    // file of GTA III runs nowhere else. The bundle of the Blade of Darkness demo lacks a sound setup that only ours
    // does without. Re-Volt's beta crashes in its own.
    { names: /^mss32$/, use: "ours", why: "a few programs do not run with their own" },

    // Of the program. Its file is the exact version, its state is in the memory of the program, and a call
    // stays in translated code: one into our module costs as much as thousands of instructions.
    { names: /^(msvcrt|msvc[rp][67]\d)d?$/, use: "own", why: "the C runtime that the program was made for" },
    // Its _stat says that "C:" does not exist. A program in the root asks for that, and ours lets it pass.
    { names: /^msvc[rp](?!140)\d{2,3}d?$/, use: "own", why: "the C runtime that the program was made for", notInRoot: true },
    { names: /^(openal32|wrap_oal|alut|a3d|cw3220)$/, use: "own", why: "it is the program's library and needs only Windows" },
];

const UNKNOWN: DllRule = { names: /^/, use: "covered", why: "no rule: our module covers what is imported" };

export function dllRule(pathOrName: string, inRoot = false): DllRule {
    const name = normalizeDllBaseName(pathOrName), module = resolveThunkedDllAlias(name);
    // A file goes by its own name: vcruntime140 is not msvcrt, although one module of ours stands for both.
    return DLL_RULES.find(({ names, use, notInRoot }) => !(inRoot && notInRoot) && names.test(name) || (use === "ours" && names.test(module))) ?? UNKNOWN;
}

/** The settings of a bundle. `dlls` is the current form, the lists are what older bundles have. */
export interface DllSettings {
    readonly dlls?: Readonly<Record<string, DllSetting>>;
    readonly appDirDlls?: readonly string[];
    readonly disabledDlls?: readonly string[];
}

/** The keys of `dlls` are names, paths or wildcards, as in the lists. */
export function dllSetting({ dlls = {}, appDirDlls, disabledDlls }: DllSettings, pathOrName: string): DllSetting | undefined {
    for (const [rule, setting] of Object.entries(dlls)) if (findDllRule([rule], pathOrName) !== null) return setting;
    if (findDllRule(appDirDlls, pathOrName) !== null) return "own";
    return findDllRule(disabledDlls, pathOrName) !== null ? "absent" : undefined;
}

export function parseDllSettings(value: unknown): Record<string, DllSetting> {
    if (typeof value !== "object" || value === null) return {};
    return Object.fromEntries(Object.entries(value).filter(([name, setting]) =>
        name.trim() !== "" && (setting === "own" || setting === "ours" || setting === "absent"))) as Record<string, DllSetting>;
}

/** Names of Windows DLLs under which mods come into a program. */
export const WRAPPED_DLLS: readonly string[] =
    ["d3d8", "d3d9", "ddraw", "dinput", "dinput8", "dsound", "msacm32", "msvfw32", "opengl32", "version", "winmm", "wsock32", "ws2_32", "xinput1_3"];

/**
 * Whether a file with this description is there to load mods. It has to run. The others under such a
 * name are for the graphics cards of today, which our module takes the place of.
 */
export function loadsMods(...descriptions: (string | null)[]): boolean {
    return descriptions.some(text => /\basi loader\b/i.test(text ?? ""));
}

export interface DllChoice {
    readonly dll: string;
    readonly source: "own" | "ours";
    readonly why: string;
}

/** What the running program got, for the report. */
class DllChoices {
    private readonly choices = new Map<string, DllChoice>();

    note(pathOrName: string, source: "own" | "ours", why: string): void {
        const dll = normalizeDllBaseName(pathOrName);
        if (!this.choices.has(dll)) this.choices.set(dll, { dll, source, why });
    }

    list(): DllChoice[] {
        return [...this.choices.values()];
    }

    reset(): void {
        this.choices.clear();
    }
}

// @transient(link-time record: System.reset clears it and the loader fills it again)
export const dllChoices = new DllChoices();
