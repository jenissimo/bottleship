import { isValidUserAddress } from "../core/memory/address-guard";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";

export const dateFromUdate: ThunkImplementation = (_ctx, mem, [src, flags, dst]) => {
    if (!isValidUserAddress(mem, src, 18, "r") || !isValidUserAddress(mem, dst, 8, "rw")) return 0x80070057;
    const v = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    const get = (n: number) => v.getUint16(src + 2 * n, true);
    let year = get(0);
    const month = get(1), day = get(3), hour = get(4), minute = get(5), second = get(6);
    if (year < 100) year += year < 30 ? 2000 : 1900;
    if (year > 9999 || month < 1 || month > 12 || day < 1 || day > 31 ||
        hour > 23 || minute > 59 || second > 59) return 0x80070057;
    const days = (Date.UTC(year, month - 1, day) - Date.UTC(1899, 11, 30)) / 86400000;
    const time = (hour * 3600 + minute * 60 + second) / 86400;
    const result = flags & 1 ? time : flags & 2 ? days : days + (days < 0 ? -time : time);
    v.setFloat64(dst, result, true);
    return 0;
};

function calendarDate(serial: number): Date | null {
    if (!Number.isFinite(serial) || serial <= -657435 || serial >= 2958466) return null;
    const days = Math.trunc(serial);
    const date = new Date(Date.UTC(1899, 11, 30) + Math.round((days + Math.abs(serial - days)) * 86400) * 1000);
    return date.getUTCFullYear() > 9999 ? null : date;
}

export const udateFromDate: ThunkImplementation = (_ctx, mem, [lo, hi, flags, dst]) => {
    if (!isValidUserAddress(mem, dst, 18, "rw")) return 0x80070057;
    if (flags !== 0) return 0x80004001;
    const words = new DataView(new ArrayBuffer(8));
    words.setUint32(0, lo, true);
    words.setUint32(4, hi, true);
    const date = calendarDate(words.getFloat64(0, true));
    if (!date) return 0x80070057;
    const year = date.getUTCFullYear();
    const dayOfYear = 1 + Math.floor((date.getTime() - Date.UTC(year, 0, 1)) / 86400000);
    const fields = [year, date.getUTCMonth() + 1, date.getUTCDay(), date.getUTCDate(),
        date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), 0, dayOfYear];
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    fields.forEach((value, i) => view.setUint16(dst + 2 * i, value, true));
    return 0;
};

export function formatDate(serial: number, mask: string): string | null {
    const date = calendarDate(serial);
    if (!date) return null;
    const year = date.getUTCFullYear(), month = date.getUTCMonth() + 1, day = date.getUTCDate();
    const hour = date.getUTCHours(), minute = date.getUTCMinutes(), second = date.getUTCSeconds();
    const two = (n: number) => String(n).padStart(2, "0");
    const twelve = /am\/pm/i.test(mask);
    const h = twelve ? hour % 12 || 12 : hour;
    const parts: Record<string, string> = {
        yyyy: String(year).padStart(4, "0"), yy: two(year % 100),
        m: String(month), mm: two(month), d: String(day), dd: two(day),
        h: String(h), hh: two(h), n: String(minute), nn: two(minute),
        s: String(second), ss: two(second), "am/pm": hour < 12 ? "AM" : "PM",
    };
    let text = "", afterHour = false;
    const tokens = mask.match(/"[^"]*"|\\.|am\/pm|y+|m+|d+|h+|n+|s+|./gi) ?? [];
    for (const token of tokens) {
        const key = token.toLowerCase();
        if (key.startsWith('"')) text += token.slice(1, -1);
        else if (key.startsWith("\\")) text += token.slice(1);
        else if (!/[a-z]/i.test(key)) text += token;
        else {
            const field = afterHour && /^mm?$/.test(key) ? key.replace(/m/g, "n") : key;
            if (!(field in parts)) return null;
            text += parts[field];
            afterHour = key.startsWith("h");
        }
    }
    return text || null;
}

export const dateFromStr: ThunkImplementation = (_ctx, mem, [src, _lcid, flags, dst]) => {
    const invalid = 0x80070057, mismatch = 0x80020005;
    if (!isValidUserAddress(mem, dst, 8, "rw")) return invalid;
    if ((flags & 3) === 3) return invalid;
    if (flags & ~0x80000003) return 0x80004001;
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    let text = "";
    for (let p = src; ; p += 2) {
        if (!isValidUserAddress(mem, p, 2, "r")) return invalid;
        const c = view.getUint16(p, true);
        if (!c) break;
        if (text.length >= 128) return mismatch;
        text += String.fromCharCode(c);
    }
    text = text.trim();
    if (text.startsWith("#") && text.endsWith("#")) text = text.slice(1, -1).trim();
    const date = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:\s+|$)/.exec(text);
    let days = 0, time = 0;
    if (date) {
        const year = Number(date[1]), month = Number(date[2]), day = Number(date[3]);
        if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31) return mismatch;
        const stamp = Date.UTC(year, month - 1, day);
        if (new Date(stamp).getUTCDate() !== day) return mismatch;
        days = (stamp - Date.UTC(1899, 11, 30)) / 86400000;
        text = text.slice(date[0].length);
    }
    if (text || !date) {
        const clock = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
        if (!clock) return mismatch;
        const hours = Number(clock[1]), minutes = Number(clock[2]), seconds = Number(clock[3] ?? 0);
        if (hours > 23 || minutes > 59 || seconds > 59) return mismatch;
        time = (hours * 3600 + minutes * 60 + seconds) / 86400;
    }
    const value = flags & 1 ? time : flags & 2 ? days : days + (days < 0 ? -time : time);
    view.setFloat64(dst, value, true);
    return 0;
};
