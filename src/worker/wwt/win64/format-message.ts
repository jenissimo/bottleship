import { EmulatorConfig, getCodePageDecoder } from "../../core/emulator-config-manager";
import { formatInteger, padConversion, type ConversionSpec } from "../../modules/crt-format-number";
import { expandMessageTemplate, FORMAT_MESSAGE_MAX_WIDTH_MASK } from "../../modules/kernel32/format-message";
import type { Win64Call } from "./abi";
import { readString } from "./modules";

export const MAX_MESSAGE_BYTES = 128 * 1024;
const IGNORE_INSERTS = 0x200, ARGUMENT_ARRAY = 0x2000;
const INVALID_PARAMETER = 87, MORE_DATA = 234;

// FormatMessage accepts one conversion per insert, without the leading percent.
const conversion = /^([-+ #0]*)([1-9]\d*|\*)?(?:\.(\d*|\*))?(I64|I32|I|ll|l|hh|h|w|z|t|j)?([diouxXcCsSp])$/;

function wrapLine(line: string, width: number): string {
    let start = 0, end = 0, result = "";
    for (const word of line.matchAll(/[^ \t]+/g)) {
        const next = word.index + word[0].length;
        if (end > start && next - start > width) {
            result += line.slice(start, end) + "\r\n";
            start = word.index;
        }
        end = next;
    }
    return result + line.slice(start);
}

/** Return the formatted text or a Win32 error code. Guest access faults are handled by the caller. */
export function expandWin64Message(c: Win64Call, template: string, flags: number, wide: boolean): string | number {
    const array = !!(flags & ARGUMENT_ARRAY);
    const maxWidth = flags & FORMAT_MESSAGE_MAX_WIDTH_MASK;
    const args = c.arg(6);
    let base: bigint | undefined;
    let shift = 0, error = INVALID_PARAMETER;
    let remaining = MAX_MESSAGE_BYTES / (wide ? 2 : 1) - 1;

    function insert(index: number, format: string): string | null {
        const match = conversion.exec(format);
        if (!match || !args) return null;
        const [, modifiers, field, digits, length = "", conv] = match;
        const stringOrChar = "sScC".includes(conv);
        if (stringOrChar ? !["", "h", "l", "w"].includes(length) : length === "w") return null;
        const int64 = ["I64", "ll", "I", "z", "t", "j"].includes(length);
        if ((array && int64) || (conv === "p" && length)) return null;

        // An array points at DWORD_PTR slots directly. va_list* points at a cursor into 8-byte slots.
        const slots = base ??= array ? args : c.memory.u64(args);
        if (!slots) return null;
        let slot = index + shift;
        const next = () => c.memory.u64(slots + BigInt(slot++ * 8));
        const size = (s: string) => s === "*" ? Number(BigInt.asIntN(32, next())) : Number(s);
        const width = size(field ?? "0");
        const precision = digits === undefined ? -1 : size(digits);
        // In va_list mode a starred insert advances the next insert number by one fewer slot.
        if (!array && (field === "*" || digits === "*")) ++shift;
        if (Math.abs(width) > remaining || precision > MAX_MESSAGE_BYTES) {
            error = MORE_DATA;
            return null;
        }
        const spec: ConversionSpec = {
            left: width < 0 || modifiers.includes("-"), zero: modifiers.includes("0"),
            plus: modifiers.includes("+"), space: modifiers.includes(" "), alt: modifiers.includes("#"),
            width: Math.abs(width), precision: precision < 0 ? null : precision,
        };
        const value = next();
        let text: string;
        if (stringOrChar) {
            const useWide = length ? length !== "h" : (conv === "s" || conv === "c") === wide;
            if (conv === "s" || conv === "S") {
                const s = value ? readString(c.memory, value, useWide, spec.precision) : "(null)";
                if (s === undefined) return null;
                text = spec.precision === null ? s : s.slice(0, spec.precision);
            } else {
                text = useWide ? String.fromCharCode(Number(value & 0xffffn))
                    : getCodePageDecoder(EmulatorConfig.getInstance().ansiCodePage).decode(Uint8Array.of(Number(value & 0xffn)));
            }
            text = padConversion("", text, spec);
        } else if (conv === "p") {
            text = formatInteger(value, "X", { ...spec, precision: 16 });
        } else {
            const bits = int64 ? 64 : length === "h" ? 16 : length === "hh" ? 8 : 32;
            const signed = conv === "d" || conv === "i";
            text = formatInteger(signed ? BigInt.asIntN(bits, value) : BigInt.asUintN(bits, value), conv, spec);
        }
        remaining -= text.length;
        if (remaining < 0) {
            error = MORE_DATA;
            return null;
        }
        return text;
    }

    const text = expandMessageTemplate(template, {
        ignoreInserts: !!(flags & IGNORE_INSERTS), maxWidth: maxWidth ? FORMAT_MESSAGE_MAX_WIDTH_MASK : 0,
    }, insert);
    if (text === null) return error;
    if (!maxWidth || maxWidth === FORMAT_MESSAGE_MAX_WIDTH_MASK) return text;
    return text.split("\r\n").map(line => wrapLine(line, maxWidth)).join("\r\n");
}
