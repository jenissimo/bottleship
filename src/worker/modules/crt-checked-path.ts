/** Path functions that know the size of their buffers: _makepath_s, _splitpath_s and _wfullpath. */
import { System } from "../core/system";
import type { ThunkResult, ThunkImplementation } from "../core/thunking/thunk-dispatcher";

import {withCrtAccessFault} from "./crt-checked-strings";
import {clearCrtText, NARROW, WIDE, writeCrtText, type CrtText} from "./crt-text";

interface CheckedPathHost {
    malloc(bytes: number): number;
    setErrno(code: number): void;
}

const EINVAL = 22;
const ERANGE = 34;
const ENOMEM = 12;
const MAX_PATH_CHARS = 32768;

function fullPath(path: string, cwd: string): string {
    let value = path.replace(/\//g, "\\");
    const trailingSeparator = /[\\/]$/.test(path);
    // Keep device namespace roots separate from ordinary UNC server/share roots.
    let prefix = /^\\\\[?.]\\/.exec(value)?.[0] ?? "";
    if (prefix) value = value.slice(prefix.length);
    const namespaceUnc = !!prefix && /^UNC\\/i.test(value);
    if (namespaceUnc) { prefix += value.slice(0, 4); value = "\\\\" + value.slice(4); }
    cwd = cwd.replace(/\//g, "\\");
    if (!value) value = cwd;
    else if (!prefix && !value.startsWith("\\\\")) {
        const drive = /^([a-z]):/i.exec(value);
        if (drive) {
            if (value[2] !== "\\") {
                const base = cwd.slice(0, 2).toLowerCase() === drive[0].toLowerCase() ? cwd : drive[0] + "\\";
                value = base.replace(/\\*$/, "\\") + value.slice(2);
            }
        } else if (value.startsWith("\\")) {
            value = cwd.slice(0, 2) + value;
        } else value = cwd.replace(/\\*$/, "\\") + value;
    }
    const unc = value.startsWith("\\\\");
    const parts = value.split("\\").filter(Boolean);
    const floor = unc ? 2 : 1;
    const normalized: string[] = [];
    for (let i = 0; i < parts.length; i++) {
        let part = parts[i]!;
        if (part === ".") continue;
        if (part === "..") { if (normalized.length > floor) normalized.pop(); }
        else {
            // Intermediate components lose a single final dot, but keep final spaces.
            if ((i < parts.length - 1 || trailingSeparator) && /[^.]\.$/.test(part)) part = part.slice(0, -1);
            normalized.push(part);
        }
    }
    if (!trailingSeparator && normalized.length > floor) {
        normalized[normalized.length - 1] = normalized[normalized.length - 1]!.replace(/[. ]+$/, "");
    }
    let result = prefix + (unc && !namespaceUnc ? "\\\\" : "") + normalized.join("\\");
    if (/^[a-z]:$/i.test(result.slice(prefix.length)) || (trailingSeparator && !result.endsWith("\\"))) result += "\\";
    return result;
}

export function registerCrtCheckedPathExports(exports: Record<string, ThunkImplementation>, host: CheckedPathHost): void {
    const error = (code: number): number => { host.setErrno(code); return code; };
    exports["_wfullpath"] = withCrtAccessFault((ctx, mem, a) => {
        const dst = (a[0] ?? 0) >>> 0, size = (a[2] ?? 0) >>> 0;
        if (dst && size === 0) { error(EINVAL); return 0; }
        const result = fullPath(WIDE.read((a[1] ?? 0) >>> 0, MAX_PATH_CHARS), System.getInstance().fileSystem.currentDir || "C:\\");
        if (dst && result.length >= size) {
            const fault = clearCrtText(ctx, mem, WIDE, dst);
            if (fault) return fault;
            error(ERANGE); return 0;
        }
        const out = dst || host.malloc((result.length + 1) * 2);
        if (!out) { error(ENOMEM); return 0; }
        return writeCrtText(ctx, mem, WIDE, out, WIDE.units(result)) ?? out >>> 0;
    });

    const makePath = (form: CrtText) => withCrtAccessFault((ctx, mem, a) => {
        const dst = (a[0] ?? 0) >>> 0, size = (a[1] ?? 0) >>> 0;
        if (!dst || !size) return error(EINVAL);
        const [drive = "", dir = "", name = "", ext = ""] = a.slice(2, 6).map((ptr) => form.read(ptr >>> 0, MAX_PATH_CHARS));
        const result = form.units((drive ? drive[0] + ":" : "") + dir +
            (dir && !/[\\/]$/.test(dir) ? "\\" : "") + name + (ext && ext[0] !== "." ? "." : "") + ext);
        if (result.length >= size) return clearCrtText(ctx, mem, form, dst) ?? error(ERANGE);
        return writeCrtText(ctx, mem, form, dst, result) ?? 0;
    });

    // (path, drive, size, dir, size, name, size, extension, size); a part that is not wanted is NULL and 0.
    const splitPath = (form: CrtText) => withCrtAccessFault((ctx, mem, a) => {
        const buffers = [1, 3, 5, 7].map((i) => ({ dst: (a[i] ?? 0) >>> 0, size: (a[i + 1] ?? 0) >>> 0 }));
        const refuse = (code: number): number | ThunkResult => {
            for (const { dst, size } of buffers) {
                const fault = dst && size ? clearCrtText(ctx, mem, form, dst) : undefined;
                if (fault) return fault;
            }
            return error(code);
        };
        if (!a[0] || buffers.some(({ dst, size }) => !dst !== !size)) return refuse(EINVAL);
        let path = form.read(a[0] >>> 0, MAX_PATH_CHARS);
        const drive = path.length >= 2 && path[1] === ":" ? path.slice(0, 2) : "";
        path = path.slice(drive.length);
        const slash = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
        const dir = path.slice(0, slash + 1), file = path.slice(slash + 1);
        const dot = file.lastIndexOf(".");
        const parts = [drive, dir, dot < 0 ? file : file.slice(0, dot), dot < 0 ? "" : file.slice(dot)].map(form.units);
        if (buffers.some(({ dst, size }, i) => dst && parts[i]!.length >= size)) return refuse(ERANGE);
        for (const [i, { dst }] of buffers.entries()) {
            const fault = dst ? writeCrtText(ctx, mem, form, dst, parts[i]!) : undefined;
            if (fault) return fault;
        }
        return 0;
    });

    exports["_makepath_s"] = makePath(NARROW);
    exports["_wmakepath_s"] = makePath(WIDE);
    exports["_splitpath_s"] = splitPath(NARROW);
    exports["_wsplitpath_s"] = splitPath(WIDE);
}