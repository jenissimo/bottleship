import { isValidAddress } from "../core/memory/address-guard";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";

const invalid = 0x80070057;
const mismatch = 0x80020005;
const overflow = 0x8002000a;
const readable = (mem: Uint8Array, p: number, n: number) =>
    p > 0 && p + n <= mem.length && isValidAddress(mem, p, n, "r");
const writable = (mem: Uint8Array, p: number, n: number) =>
    p > 0 && p + n <= mem.length && isValidAddress(mem, p, n, "rw");

export const parseNumber: ThunkImplementation = (_ctx, mem, args) => {
    const str = args[0] >>> 0, info = args[3] >>> 0, out = args[4] >>> 0;
    if (!readable(mem, str, 2) || !writable(mem, info, 24)) return invalid;
    const v = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    const capacity = v.getInt32(info, true), flags = v.getUint32(info + 4, true);
    if (capacity <= 0 || !writable(mem, out, capacity)) return invalid;
    let input = "";
    for (let p = str; ; p += 2) {
        if (!readable(mem, p, 2)) return invalid;
        const c = v.getUint16(p, true);
        if (!c) break;
        if (input.length >= 65536) return overflow;
        input += String.fromCharCode(c);
    }
    let i = 0, used = 0, power = 0, digits = "";
    const spaces = (bit: number) => {
        if (flags & bit) while (i < input.length && /\s/.test(input[i])) { i++; used |= bit; }
    };
    spaces(1);
    if (input[i] === "-" && flags & 16) { i++; used |= 0x10010; }
    else if (input[i] === "+" && flags & 4) { i++; used |= 4; }
    const comma = [7, 10, 12, 16].includes(args[1] & 1023);
    const decimal = comma ? "," : ".", group = comma ? "." : ",";
    for (; i < input.length; i++) {
        const c = input[i];
        if (c >= "0" && c <= "9") {
            digits += c;
            if (used & 256) power--;
        } else if (c === decimal && flags & 256 && !(used & 256)) used |= 256;
        else if (c === group && flags & 512 && digits && !(used & 256)) used |= 512;
        else break;
    }
    if (flags & 2048) {
        const match = /^[eE][+-]?\d+/.exec(input.slice(i));
        if (match) {
            power += Number(match[0].slice(1));
            if (Math.abs(power) > 0x7fffffff) return overflow;
            used |= 2048;
            i += match[0].length;
        }
    }
    spaces(2);
    v.setInt32(info, 0, true);
    mem.fill(0, info + 8, info + 24);
    if (!digits || (flags & 4096 && i !== input.length)) return mismatch;
    digits = digits.replace(/^0+/, "");
    if (digits) {
        const significant = digits.replace(/0+$/, "");
        power += digits.length - significant.length;
        digits = significant;
    } else {
        digits = "0";
        power = 0;
        used &= ~0x10000;
    }
    if (digits.length > capacity) {
        power += digits.length - capacity;
        digits = digits.slice(0, capacity);
        used |= 0x20000;
    }
    for (let j = 0; j < digits.length; j++) mem[out + j] = digits.charCodeAt(j) - 48;
    v.setInt32(info, digits.length, true);
    v.setUint32(info + 8, used, true);
    v.setInt32(info + 12, i, true);
    v.setInt32(info + 20, power, true);
    return 0;
};

export const numberFromParse: ThunkImplementation = (_ctx, mem, args) => {
    const info = args[0] >>> 0, digits = args[1] >>> 0, bits = args[2], out = args[3] >>> 0;
    if (!readable(mem, info, 24) || !writable(mem, out, 16)) return invalid;
    const v = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    const n = v.getInt32(info, true);
    if (n < 1 || n > 65536 || !readable(mem, digits, n)) return invalid;
    if (v.getInt32(info + 16, true)) return 0x80004001;
    let text = v.getUint32(info + 8, true) & 0x10000 ? "-" : "";
    for (let i = 0; i < n; i++) {
        if (mem[digits + i] > 9) return invalid;
        text += String(mem[digits + i]);
    }
    const value = Number(text + "e" + v.getInt32(info + 20, true));
    if (!Number.isFinite(value)) return overflow;
    let type = 0;
    if (Number.isInteger(value)) {
        for (const [vt, low, high] of [[17, 0, 255], [2, -32768, 32767], [18, 0, 65535],
            [3, -2147483648, 2147483647], [19, 0, 4294967295]]) {
            if (bits & (1 << vt) && value >= low && value <= high) { type = vt; break; }
        }
    }
    if (!type && bits & 16 && Number.isFinite(Math.fround(value))) type = 4;
    if (!type && bits & 32) type = 5;
    if (!type) return overflow;
    mem.fill(0, out, out + 16);
    v.setUint16(out, type, true);
    if (type === 5) v.setFloat64(out + 8, value, true);
    else if (type === 4) v.setFloat32(out + 8, value, true);
    else if (type === 2 || type === 18) v.setUint16(out + 8, value, true);
    else v.setUint32(out + 8, value, true);
    return 0;
};
