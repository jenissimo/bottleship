// Locale and string conversion functions for kernel32
// GetACP, GetOEMCP, WideCharToMultiByte, MultiByteToWideChar, etc.

import { type HleDispatcher, ThunkImplementation, ThunkResult } from '../../core/thunking/thunk-dispatcher';
import { Logger, LogCategory } from '../../core/logger';
import { Marshaler } from '../../core/memory/marshaler';
import { Mem } from '../../core/memory/mem-accessor';
import { System } from '../../core/system';
import { EmulatorConfig, getCodePageDecoder, encodeAnsiString, isKnownCodePage, isSingleByteCodePage } from '../../core/emulator-config-manager';
import { doubleBytePage, type DoubleBytePage } from '../../core/double-byte-page';
import { encodeAnsi } from '../codepage-utils';
import { asBufferSource } from '../../../dom-buffer';
import { borrowGuestMemory } from '../../core/memory/guest-memory';
import {
    type LocaleEntry, LOCALE_ALLOW_NEUTRAL_NAMES, LOCALE_SYSTEM_DEFAULT, LOCALE_USER_DEFAULT, localeFromLcid, localeFromName,
} from './locale-names';
import {
    LOCALE_CACHE_SIZE, LOCALE_FONTSIGNATURE, LOCALE_RETURN_GENITIVE_NAMES, LOCALE_RETURN_NUMBER, LOCALE_SSHORTTIME,
    encodeLocaleAnsi, ensureLocaleCache, localeAnsiCodePage, localeInfo, localeText, localeWideData,
    _localeACache, _localeFastLcids, _localeIsNumber, _localeWCache, _localeWNumCache,
} from './locale-data';
// The same tables the trap-free MultiByteToWideChar/WideCharToMultiByte stubs are
// serialised from, so both tiers translate a byte identically by construction.
import { codePageToUnicodeLut, codePageToByteLut } from './codepage-lut';
import { localeString } from './locale-db';
import { LocaleField } from './locale-db-schema';

// @transient(constant table)
const GREGORIAN_CALENDAR_IDS = new Set([0, 1, 2, 9, 10, 11, 12]);

/** CAL_ITWODIGITYEARMAX of the Gregorian calendars. */
const TWO_DIGIT_YEAR_MAX = '2029';

/**
 * get_calendar_info for the Gregorian calendars: every name and picture is the locale's
 * own, so each CALTYPE maps onto the LCTYPE GetLocaleInfoW answers it with.
 */
function resolveCalendarInfoString(entry: LocaleEntry, calendar: number, calType: number): string | undefined {
    if (!GREGORIAN_CALENDAR_IDS.has(calendar)) return undefined;
    const genitive = calType & LOCALE_RETURN_GENITIVE_NAMES;
    const t = calType & 0xffff;
    let lctype: number;
    if (t === 0x01) return String(calendar);                   // CAL_ICALINTVALUE
    else if (t === 0x30) return TWO_DIGIT_YEAR_MAX;            // CAL_ITWODIGITYEARMAX
    else if (t === 0x04) return localeString(entry.locale, LocaleField.SEraString);
    else if (t === 0x39) return localeString(entry.locale, LocaleField.SAbbrevEraString);
    else if (t === 0x05) lctype = 0x001f;                      // CAL_SSHORTDATE
    else if (t === 0x06) lctype = 0x0020;                      // CAL_SLONGDATE
    else if (t >= 0x07 && t <= 0x0d) lctype = 0x002a + t - 0x07;   // CAL_SDAYNAME1..7
    else if (t >= 0x0e && t <= 0x14) lctype = 0x0031 + t - 0x0e;   // CAL_SABBREVDAYNAME1..7
    else if (t >= 0x15 && t <= 0x20) lctype = 0x0038 + t - 0x15;   // CAL_SMONTHNAME1..12
    else if (t === 0x21) lctype = 0x100e;                           // CAL_SMONTHNAME13
    else if (t >= 0x22 && t <= 0x2d) lctype = 0x0044 + t - 0x22;   // CAL_SABBREVMONTHNAME1..12
    else if (t === 0x2e) lctype = 0x100f;                           // CAL_SABBREVMONTHNAME13
    else if (t === 0x2f) lctype = 0x1006;                           // CAL_SYEARMONTH
    else if (t >= 0x31 && t <= 0x37) lctype = 0x0060 + t - 0x31;   // CAL_SSHORTESTDAYNAME1..7
    else if (t === 0x38) lctype = 0x0078;                           // CAL_SMONTHDAY
    else return undefined;
    return localeText(entry, lctype | genitive);
}

function enumCalendarInfo(
    ctx: any,
    mem: Uint8Array,
    args: number[],
    wide: boolean
): number | ThunkResult {
    const lpCalInfoEnumProc = args[0];
    const locale = args[1];
    const calendar = args[2];
    const calType = args[3];
    const label = wide ? "EnumCalendarInfoW" : "EnumCalendarInfoA";

    const entry = localeFromLcid(locale);
    if (!lpCalInfoEnumProc || !entry) {
        setLastError(ERROR_INVALID_PARAMETER);
        return 0;
    }

    const info = resolveCalendarInfoString(entry, calendar, calType);
    if (info === undefined) {
        Logger.verbose(LogCategory.KERNEL32,
            `${label}(locale=0x${locale.toString(16)}, calendar=${calendar}, calType=0x${calType.toString(16)}) — no data`);
        return 1;
    }

    const system = System.getInstance();
    const process = system.process;
    if (!process || system.isExiting) return 1;
    if (process.dispatcher.hasActiveAsyncThunks()) return 1;

    const callbackManager = process.dispatcher.callbackManager;
    if (!callbackManager) return 1;

    const STACK_CLEANUP = 4 * 4;
    const CALLBACK_CLEANUP = 4;
    let infoPtr = 0;

    if (wide) {
        const bytes = (info.length + 1) * 2;
        infoPtr = process.memory.alloc(bytes);
        Marshaler.writeWideString(mem, infoPtr, info, info.length + 1);
    } else {
        const bytes = encodeAnsi(info + "\0");
        infoPtr = process.memory.alloc(bytes.length);
        mem.set(bytes, infoPtr);
    }

    Logger.verbose(LogCategory.KERNEL32,
        `${label}(locale=0x${locale.toString(16)}, calendar=${calendar}, calType=0x${calType.toString(16)}) -> "${info}"`);

    callbackManager.saveSuspendedThunkContext(ctx, STACK_CLEANUP);
    const { callbackId } = callbackManager.invokeCallback(
        lpCalInfoEnumProc,
        [infoPtr],
        CALLBACK_CLEANUP,
        () => {
            process.memory.free(infoPtr);
            return 1;
        },
        false,
        label
    );

    return {
        value: 1,
        suspendedForCallback: true,
        callbackId,
        stackCleanup: STACK_CLEANUP,
    };
}

export const exports: Record<string, ThunkImplementation> = {
    'GetSystemDefaultLangID': (ctx, mem, args) => {
        // LANGID = low word of LCID
        return EmulatorConfig.getInstance().lcid & 0xFFFF;
    },

    'GetSystemDefaultUILanguage': (_ctx, _mem, _args) => {
        return EmulatorConfig.getInstance().lcid & 0xFFFF;
    },

    'GetUserDefaultLangID': (ctx, mem, args) => {
        return EmulatorConfig.getInstance().lcid & 0xFFFF;
    },

    'GetUserDefaultUILanguage': (_ctx, _mem, _args) => {
        return EmulatorConfig.getInstance().lcid & 0xFFFF;
    },

    'GetThreadLocale': (_ctx, _mem, _args) => {
        return EmulatorConfig.getInstance().lcid;
    },

    'GetUserDefaultLCID': (ctx, mem, args) => {
        return EmulatorConfig.getInstance().lcid;
    },

    'GetSystemDefaultLCID': (ctx, mem, args) => {
        return EmulatorConfig.getInstance().lcid;
    },

    'ConvertDefaultLocale': (ctx, mem, args) => {
        const locale = args[0];
        const LOCALE_USE_CP_ACP = 0x02000000;
        if (locale & LOCALE_USE_CP_ACP) {
            return locale & ~LOCALE_USE_CP_ACP;
        }
        return locale | LOCALE_USE_CP_ACP;
    },

    'GetACP': (ctx, mem, args) => {
        return EmulatorConfig.getInstance().ansiCodePage;
    },

    'GetOEMCP': (ctx, mem, args) => {
        return EmulatorConfig.getInstance().oemCodePage;
    },

    'IsDBCSLeadByte': (_ctx, _mem, args) => isLeadByte(0, args[0]!),

    'IsDBCSLeadByteEx': (_ctx, _mem, args) => isLeadByte(args[0]!, args[1]!),

    'IsValidCodePage': (_ctx, _mem, args) => isKnownCodePage(args[0]! >>> 0) ? 1 : 0,

    // The default pseudo-LCIDs are not locales; anything else is valid when it names one,
    // neutral LCIDs included.
    'IsValidLocale': (_ctx, _mem, args) => {
        const lcid = args[0]! >>> 0;
        if (lcid === 0 || lcid === LOCALE_USER_DEFAULT || lcid === LOCALE_SYSTEM_DEFAULT) return 0;
        return localeFromLcid(lcid, LOCALE_ALLOW_NEUTRAL_NAMES) ? 1 : 0;
    },

    // GetLocaleInfoA is GetLocaleInfoW followed by a WideCharToMultiByte through the
    // locale's own ANSI page, which is why a too-small buffer is FILLED here and left
    // untouched by the W form. RETURN_NUMBER and FONTSIGNATURE skip the conversion: the
    // W answer lands in the buffer as-is and the count is scaled to bytes.
    'GetLocaleInfoA': (_ctx, mem, args) => {
        const [lcid, lcType, lpLCData] = args as [number, number, number];
        const cchData = args[3]! | 0;
        const cleanType = lcType & 0xffff;
        if (cchData < 0 || (cchData > 0 && !lpLCData)) {
            setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        if (cleanType === LOCALE_SSHORTTIME || (lcType & LOCALE_RETURN_GENITIVE_NAMES)) {
            setLastError(ERROR_INVALID_FLAGS);
            return 0;
        }
        const entry = localeFromLcid(lcid);
        if (!entry) {
            setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        if (cleanType === LOCALE_FONTSIGNATURE || (lcType & LOCALE_RETURN_NUMBER)) {
            return getLocaleInfoWFor(mem, entry, lcType, lpLCData, cchData >> 1) * 2;
        }
        const value = localeInfo(entry, lcType);
        if (value === undefined) {
            setLastError(ERROR_INVALID_FLAGS);
            return 0;
        }
        const encoded = encodeLocaleAnsi(localeWideData(lcType, value), localeAnsiCodePage(entry, lcType));
        if (cchData === 0) return encoded.length;
        mem.set(cchData < encoded.length ? encoded.subarray(0, cchData) : encoded, lpLCData);
        if (encoded.length > cchData) { setLastError(ERROR_INSUFFICIENT_BUFFER); return 0; }
        return encoded.length;
    },

    // The kernelbase contract, in order: a negative count or a sized call with no buffer is
    // ERROR_INVALID_PARAMETER, as is an LCID that names no locale; an LCTYPE off the end of
    // get_locale_info's switch is ERROR_INVALID_FLAGS; a buffer that cannot hold the answer
    // is ERROR_INSUFFICIENT_BUFFER and NOTHING is written. Each is a case the inline stub
    // declines to JS precisely because JS owns last-error.
    'GetLocaleInfoW': (_ctx, mem, args) => {
        const [lcid, lcType, lpLCData] = args as [number, number, number];
        const cchData = args[3]! | 0;
        if (cchData < 0 || (cchData > 0 && !lpLCData)) {
            setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        const entry = localeFromLcid(lcid);
        if (!entry) {
            setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        return getLocaleInfoWFor(mem, entry, lcType, lpLCData, cchData);
    },

    // GetLocaleInfoW keyed by name: the named locale's own row answers, a neutral's too.
    'GetLocaleInfoEx': (_ctx, mem, args) => {
        const lpLocaleName = args[0]!;
        const lcType = args[1]! >>> 0;
        const lpLCData = args[2]!;
        const cchData = args[3]! | 0;
        const entry = localeFromName(lpLocaleName ? Marshaler.readStringW(mem, lpLocaleName) : null);
        if (!entry || cchData < 0 || (cchData > 0 && !lpLCData)) {
            setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        return getLocaleInfoWFor(mem, entry, lcType, lpLCData, cchData);
    },

    'EnumCalendarInfoA': (ctx, mem, args) => enumCalendarInfo(ctx, mem, args, false),

    'EnumCalendarInfoW': (ctx, mem, args) => enumCalendarInfo(ctx, mem, args, true),

    'WideCharToMultiByte': (ctx, mem, args) => {
        const CodePage = args[0];
        const dwFlags = args[1];
        const lpWideCharStr = args[2];
        const cchWideChar = args[3] | 0;
        const lpMultiByteStr = args[4];
        const cbMultiByte = args[5] | 0;
        const lpDefaultChar = args[6];
        const lpUsedDefaultChar = args[7];

        // The kernelbase parameter contract, before anything is read or written.
        if (!lpWideCharStr || cchWideChar === 0 || (!lpMultiByteStr && cbMultiByte) || cbMultiByte < 0) {
            setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }

        const wideStr = (cchWideChar === -1) ? 
            Marshaler.readWideString(mem, lpWideCharStr) : 
            (() => {
                let s = "";
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                const count = Math.min(cchWideChar, (mem.length - lpWideCharStr) / 2);
                for (let i = 0; i < count; i++) {
                    s += String.fromCharCode(view.getUint16(lpWideCharStr + i * 2, true));
                }
                return s;
            })();

        const effectiveCp = resolveCodePage(CodePage);
        if (dwFlags & ~(effectiveCp === 65001 ? WC_FLAGS | WC_ERR_INVALID_CHARS : WC_FLAGS)) {
            setLastError(ERROR_INVALID_FLAGS);
            return 0;
        }
        const strToEncode = wideStr + (cchWideChar === -1 ? "\0" : "");
        if ((dwFlags & WC_ERR_INVALID_CHARS) && /\p{Surrogate}/u.test(strToEncode)) {
            setLastError(ERROR_NO_UNICODE_TRANSLATION);
            return 0;
        }
        const doubleByte = doubleBytePage(effectiveCp);
        const encoded = doubleByte
            ? doubleByte.encode(strToEncode, defaultCharacter(mem, lpDefaultChar, doubleByte))
            : encodeAnsiString(strToEncode, effectiveCp);

        // lpDefaultChar / lpUsedDefaultChar are OUT-of-band contract, not decoration:
        // encodeAnsiString silently substitutes '?', and a caller that passes an LPBOOL and
        // reads it back was, until this wrote it, reading its own uninitialised stack.
        // Win32 forbids both for UTF-7/UTF-8 and fails the call rather than ignoring them.
        if (lpDefaultChar !== 0 || lpUsedDefaultChar !== 0) {
            if (effectiveCp === 65000 || effectiveCp === 65001) {
                System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
                return 0;
            }
            const rev = codePageToByteLut(effectiveCp);
            const defaultByte = (lpDefaultChar > 0 && lpDefaultChar < mem.length) ? mem[lpDefaultChar]! : 0x3F;
            let usedDefault = false;
            if (rev) {
                // A reverse LUT exists only for a single-byte page, where one code point is
                // one byte — which is what makes the char index a valid byte index here.
                for (let i = 0; i < strToEncode.length && i < encoded.length; i++) {
                    if (rev[strToEncode.charCodeAt(i)] === 0xffff) {
                        usedDefault = true;
                        encoded[i] = defaultByte;
                    }
                }
            } else if (doubleByte) {
                usedDefault = !doubleByte.canEncode(strToEncode);
            } else {
                // A multi-byte page has no reverse LUT to test a code point against, and
                // writing FALSE from a path that cannot know is a positive claim we have no
                // basis for — encodeAnsiString has already substituted. Decode what it
                // actually produced and compare: a round trip that differs IS a substitution.
                usedDefault = getCodePageDecoder(effectiveCp).decode(asBufferSource(encoded)) !== strToEncode;
            }
            if (validGuestDword(mem, lpUsedDefaultChar)) {
                new DataView(mem.buffer, mem.byteOffset, mem.byteLength)
                    .setUint32(lpUsedDefaultChar, usedDefault ? 1 : 0, true);
            }
        }

        if (cbMultiByte === 0) {
            return encoded.length;
        }

        // Win32 fills the destination up to cbMultiByte and then FAILS: 0 plus
        // ERROR_INSUFFICIENT_BUFFER (wcstombs_sbcs). Returning the truncated length instead
        // reports success for a string the caller never got — and it is the case both the
        // inline stub and the fast path decline INTO this tier.
        const toWrite = doubleByte ? doubleByte.wholeCharacters(encoded, cbMultiByte) : Math.min(encoded.length, cbMultiByte);
        mem.set(encoded.subarray(0, toWrite), lpMultiByteStr);

        Logger.verbose(LogCategory.KERNEL32,
            `WideCharToMultiByte(cp=${CodePage}, wstr=0x${lpWideCharStr.toString(16)}) "${wideStr.slice(0, 120)}" -> ANSI len=${toWrite}`);

        if (encoded.length > cbMultiByte) { setLastError(ERROR_INSUFFICIENT_BUFFER); return 0; }
        return toWrite;
    },

    'MultiByteToWideChar': (ctx, mem, args) => {
        // Counted HERE, not only at the fast path's bail sites: a call that never reaches the
        // fast-path table at all (an unbound stub) would otherwise be invisible to both.
        localeFastPathStats.mbtwcThunk++;
        const CodePage = args[0];
        const dwFlags = args[1];
        const lpMultiByteStr = args[2];
        const cbMultiByte = args[3] | 0;
        const lpWideCharStr = args[4];
        const cchWideChar = args[5] | 0;

        // The kernelbase parameter contract, before anything is read or written.
        if (!lpMultiByteStr || cbMultiByte === 0 || (!lpWideCharStr && cchWideChar) || cchWideChar < 0) {
            setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }

        const effectiveCp = resolveCodePage(CodePage);
        if ((dwFlags & ~MB_FLAGS) || (dwFlags & MB_FORMS) === MB_FORMS) {
            setLastError(ERROR_INVALID_FLAGS);
            return 0;
        }
        const terminator = cbMultiByte === -1 ? mem.indexOf(0, lpMultiByteStr) : -1;
        const end = cbMultiByte !== -1 ? lpMultiByteStr + cbMultiByte : terminator < 0 ? mem.length : terminator + 1;
        const bytes = mem.subarray(lpMultiByteStr, end);
        const wideStr = getCodePageDecoder(effectiveCp).decode(asBufferSource(bytes));
        if ((dwFlags & MB_ERR_INVALID_CHARS) && !isValidText(bytes, wideStr, effectiveCp)) {
            setLastError(ERROR_NO_UNICODE_TRANSLATION);
            return 0;
        }

        if (cchWideChar === 0) {
            return wideStr.length;
        }

        // Per Win32 contract: when the source is explicitly sized (cbMultiByte != -1)
        // the output is NOT null-terminated. Marshaler.writeWideString reserves a slot
        // for a terminator (`maxChars - 1`) and would drop the last char — cchWideChar=1
        // then writes zero chars, which breaks games that use MultiByteToWideChar as a
        // single-char ANSI→WCHAR translator.
        const toWrite = Math.min(wideStr.length, cchWideChar);
        if (toWrite > 0 && lpWideCharStr > 0 && lpWideCharStr + toWrite * 2 <= mem.length) {
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            for (let i = 0; i < toWrite; i++) {
                view.setUint16(lpWideCharStr + i * 2, wideStr.charCodeAt(i), true);
            }
        }
        // Win32 fills up to cchWideChar and then FAILS: 0 plus ERROR_INSUFFICIENT_BUFFER
        // (mbstowcs_sbcs). A truncated string reported as a success is a different program,
        // and this is the tier the inline stub and the fast path decline INTO.
        if (wideStr.length > cchWideChar) { setLastError(ERROR_INSUFFICIENT_BUFFER); return 0; }
        return toWrite;
    },

    'GetStringTypeA': (ctx, mem, args) => {
        // BOOL GetStringTypeA(LCID Locale, DWORD dwInfoType, LPCSTR lpSrcStr, int cchSrc, LPWORD lpCharType)
        const locale = args[0];
        const dwInfoType = args[1];
        const lpSrcStr = args[2];
        const cchSrc = args[3] | 0;
        const lpCharType = args[4];

        if (!lpSrcStr || !lpCharType || cchSrc === 0) return 0;

        const count = (cchSrc === -1) ? (() => {
            let len = 0;
            while (lpSrcStr + len < mem.length && mem[lpSrcStr + len] !== 0) len++;
            return len + 1;
        })() : cchSrc;

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

        for (let i = 0; i < count; i++) {
            if (lpSrcStr + i >= mem.length) break;
            const ch = mem[lpSrcStr + i];
            let type = 0;

            if (dwInfoType === 1) { // CT_CTYPE1
                if (ch >= 0x41 && ch <= 0x5A) type |= 0x0001 | 0x0100; // C1_UPPER | C1_ALPHA
                if (ch >= 0x61 && ch <= 0x7A) type |= 0x0002 | 0x0100; // C1_LOWER | C1_ALPHA
                if (ch >= 0x30 && ch <= 0x39) type |= 0x0004 | 0x0080; // C1_DIGIT | C1_XDIGIT
                if (ch >= 0x41 && ch <= 0x46) type |= 0x0080; // C1_XDIGIT (A-F)
                if (ch >= 0x61 && ch <= 0x66) type |= 0x0080; // C1_XDIGIT (a-f)
                if (ch === 0x20 || ch === 0x09) type |= 0x0008 | 0x0040; // C1_SPACE | C1_BLANK
                if (ch === 0x0A || ch === 0x0D || ch === 0x0B || ch === 0x0C) type |= 0x0008; // C1_SPACE
                if (ch < 0x20 || ch === 0x7F) type |= 0x0020; // C1_CNTRL
                if ((ch >= 0x21 && ch <= 0x2F) || (ch >= 0x3A && ch <= 0x40) ||
                    (ch >= 0x5B && ch <= 0x60) || (ch >= 0x7B && ch <= 0x7E)) {
                    type |= 0x0010; // C1_PUNCT
                }
            }

            const dstAddr = lpCharType + i * 2;
            if (dstAddr + 1 < mem.length) {
                view.setUint16(dstAddr, type, true);
            }
        }

        return 1; // TRUE
    },

    // BOOL GetStringTypeW(DWORD dwInfoType, LPCWSTR lpSrcStr, int cchSrc, LPWORD lpCharType)
    'GetStringTypeW': (_ctx, mem, args) => stringTypeW(mem, args[0]!, args[1]!, args[2]! | 0, args[3]!),

    'LCMapStringW': (ctx, mem, args) => {
        const Locale = args[0];
        const dwMapFlags = args[1];
        const lpSrcStr = args[2];
        const cchSrc = args[3] | 0;
        const lpDestStr = args[4];
        const cchDest = args[5] | 0;

        if (lpSrcStr === 0) return 0;

        const LCMAP_SORTKEY = 0x00000400;

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

        const src = (cchSrc === -1) ?
            Marshaler.readWideString(mem, lpSrcStr) :
            (() => {
                let s = "";
                const count = Math.min(cchSrc, (mem.length - lpSrcStr) / 2);
                for (let i = 0; i < count; i++) {
                    s += String.fromCharCode(view.getUint16(lpSrcStr + i * 2, true));
                }
                return s;
            })();

        if (dwMapFlags & LCMAP_SORTKEY) {
            // Sort key is a BYTE array (not wide string), return value is byte count
            // Simple sort key: write low byte of each char + separator bytes + null
            const srcChars = (cchSrc === -1) ? src.length : cchSrc;
            const keyLen = srcChars + 3; // chars + 0x01 + 0x01 + 0x00
            if (cchDest === 0) return keyLen;
            if (!lpDestStr) return 0;

            const toWrite = Math.min(keyLen, cchDest);
            for (let i = 0; i < Math.min(srcChars, toWrite); i++) {
                const ch = src.charCodeAt(i);
                mem[lpDestStr + i] = (ch & 0xFF) || 0x01; // replace null bytes with 0x01
            }
            let pos = Math.min(srcChars, toWrite);
            if (pos < toWrite) mem[lpDestStr + pos++] = 0x01;
            if (pos < toWrite) mem[lpDestStr + pos++] = 0x01;
            if (pos < toWrite) mem[lpDestStr + pos++] = 0x00;
            return toWrite;
        }

        let result = src;
        if (dwMapFlags & 0x00000100) { // LCMAP_LOWERCASE
            result = mapCaseSimple(src, false);
        } else if (dwMapFlags & 0x00000200) { // LCMAP_UPPERCASE
            result = mapCaseSimple(src, true);
        }

        return writeCaseMappedW(mem, lpDestStr, cchDest, result, cchSrc === -1);
    },

    'LCMapStringA': (ctx, mem, args) => {
        const Locale = args[0];
        const dwMapFlags = args[1];
        const lpSrcStr = args[2];
        const cchSrc = args[3] | 0;
        const lpDestStr = args[4];
        const cchDest = args[5] | 0;

        if (lpSrcStr === 0) return 0;

        const LCMAP_SORTKEY = 0x00000400;

        // Read ANSI source string
        let srcLen: number;
        if (cchSrc === -1) {
            srcLen = 0;
            while (lpSrcStr + srcLen < mem.length && mem[lpSrcStr + srcLen] !== 0) srcLen++;
            srcLen++; // include null terminator
        } else {
            srcLen = cchSrc;
        }

        if (dwMapFlags & LCMAP_SORTKEY) {
            // Sort key is a byte array: copy bytes + add null terminator
            // Simple sort key: each byte as-is, terminated by 0x01, 0x01, 0x00
            const keyLen = srcLen + 3; // bytes + separator + separator + null
            if (cchDest === 0) return keyLen;
            if (!lpDestStr) return 0;

            const toWrite = Math.min(keyLen, cchDest);
            for (let i = 0; i < Math.min(srcLen, toWrite); i++) {
                mem[lpDestStr + i] = mem[lpSrcStr + i] || 0x01; // replace nulls with 0x01
            }
            // Append terminators if space allows
            let pos = Math.min(srcLen, toWrite);
            if (pos < toWrite) mem[lpDestStr + pos++] = 0x01;
            if (pos < toWrite) mem[lpDestStr + pos++] = 0x01;
            if (pos < toWrite) mem[lpDestStr + pos++] = 0x00;
            return toWrite;
        }

        // Case mapping
        const src = getCodePageDecoder(EmulatorConfig.getInstance().ansiCodePage).decode(asBufferSource(mem.subarray(lpSrcStr, lpSrcStr + srcLen)));
        let result: string;
        if (dwMapFlags & 0x00000100) { // LCMAP_LOWERCASE
            result = src.toLowerCase();
        } else if (dwMapFlags & 0x00000200) { // LCMAP_UPPERCASE
            result = src.toUpperCase();
        } else {
            result = src;
        }

        const resultLen = cchSrc === -1 ? result.length : srcLen;
        if (cchDest === 0) return resultLen;
        if (!lpDestStr) return 0;

        const toWrite = Math.min(resultLen, cchDest);
        const resultBytes = encodeAnsi(result);
        mem.set(resultBytes.subarray(0, toWrite), lpDestStr);
        return toWrite;
    },

    'LCMapStringEx': (ctx, mem, args) => {
        const lpLocaleName = args[0];
        const dwMapFlags = args[1];
        const lpSrcStr = args[2];
        const cchSrc = args[3] | 0;
        const lpDestStr = args[4];
        const cchDest = args[5] | 0;
        const lpVersionInformation = args[6];
        const lpReserved = args[7];
        const sortHandle = args[8];

        const localeName = lpLocaleName ? Marshaler.readWideString(mem, lpLocaleName) : 'invariant';
        
        Logger.verbose(LogCategory.KERNEL32, `LCMapStringEx(locale="${localeName}", flags=0x${dwMapFlags.toString(16)}, src=0x${lpSrcStr.toString(16)}, cchSrc=${cchSrc}, dest=0x${lpDestStr.toString(16)}, cchDest=${cchDest})`);

        if (lpSrcStr === 0) return 0;

        const LCMAP_SORTKEY = 0x00000400;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

        const src = (cchSrc === -1) ?
            Marshaler.readWideString(mem, lpSrcStr) :
            (() => {
                let s = "";
                const count = Math.min(cchSrc, (mem.length - lpSrcStr) / 2);
                for (let i = 0; i < count; i++) {
                    s += String.fromCharCode(view.getUint16(lpSrcStr + i * 2, true));
                }
                return s;
            })();

        if (dwMapFlags & LCMAP_SORTKEY) {
            const srcChars = (cchSrc === -1) ? src.length : cchSrc;
            const keyLen = srcChars + 3;
            if (cchDest === 0) return keyLen;
            if (!lpDestStr) return 0;
            const toWrite = Math.min(keyLen, cchDest);
            for (let i = 0; i < Math.min(srcChars, toWrite); i++) {
                const ch = src.charCodeAt(i);
                mem[lpDestStr + i] = (ch & 0xFF) || 0x01;
            }
            let pos = Math.min(srcChars, toWrite);
            if (pos < toWrite) mem[lpDestStr + pos++] = 0x01;
            if (pos < toWrite) mem[lpDestStr + pos++] = 0x01;
            if (pos < toWrite) mem[lpDestStr + pos++] = 0x00;
            return toWrite;
        }

        let result = src;
        if (dwMapFlags & 0x00000100) { // LCMAP_LOWERCASE
            result = src.toLowerCase();
        } else if (dwMapFlags & 0x00000200) { // LCMAP_UPPERCASE
            result = src.toUpperCase();
        }

        return writeCaseMappedW(mem, lpDestStr, cchDest, result, cchSrc === -1);
    },

    'GetCPInfo': (ctx, mem, args) => {
        const lpCPInfo = args[1] >>> 0;
        if (!lpCPInfo || lpCPInfo + CPINFO_SIZE > mem.length) return 0;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        writeCPInfo(view, mem, lpCPInfo, args[0] >>> 0);
        return 1;
    },

    // ==================== String Functions ====================

    'lstrlenA': (ctx, mem, args) => {
        const lpString = args[0];
        if (!lpString || lpString >= mem.length) return 0;
        let len = 0;
        while (lpString + len < mem.length && mem[lpString + len] !== 0) {
            len++;
        }
        return len;
    },

    'lstrlenW': (ctx, mem, args) => {
        const lpString = args[0];
        if (!lpString || lpString >= mem.length) return 0;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        let len = 0;
        while (lpString + len * 2 + 1 < mem.length && view.getUint16(lpString + len * 2, true) !== 0) {
            len++;
        }
        return len;
    },

    'lstrcpyA': (ctx, mem, args) => {
        const lpString1 = args[0]; // destination
        const lpString2 = args[1]; // source
        if (!lpString1 || !lpString2) return 0;

        let i = 0;
        while (lpString2 + i < mem.length && lpString1 + i < mem.length) {
            const ch = mem[lpString2 + i];
            mem[lpString1 + i] = ch;
            if (ch === 0) break;
            i++;
        }
        // Ensure null termination
        if (lpString1 + i < mem.length) {
            mem[lpString1 + i] = 0;
        }
        return lpString1;
    },

    'lstrcpyW': (ctx, mem, args) => {
        const lpString1 = args[0]; // destination
        const lpString2 = args[1]; // source
        if (!lpString1 || !lpString2) return 0;

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        let i = 0;
        while (lpString2 + i * 2 + 1 < mem.length && lpString1 + i * 2 + 1 < mem.length) {
            const ch = view.getUint16(lpString2 + i * 2, true);
            view.setUint16(lpString1 + i * 2, ch, true);
            if (ch === 0) break;
            i++;
        }
        return lpString1;
    },

    'lstrcatA': (ctx, mem, args) => {
        const lpString1 = args[0]; // destination
        const lpString2 = args[1]; // source to append
        if (!lpString1 || !lpString2) return 0;

        // Find end of destination
        let destEnd = 0;
        while (lpString1 + destEnd < mem.length && mem[lpString1 + destEnd] !== 0) {
            destEnd++;
        }

        // Copy source
        let i = 0;
        while (lpString2 + i < mem.length && lpString1 + destEnd + i < mem.length) {
            const ch = mem[lpString2 + i];
            mem[lpString1 + destEnd + i] = ch;
            if (ch === 0) break;
            i++;
        }
        return lpString1;
    },

    'lstrcatW': (ctx, mem, args) => {
        const lpString1 = args[0];
        const lpString2 = args[1];
        if (!lpString1 || !lpString2) return 0;

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        let destEnd = 0;
        while (lpString1 + destEnd * 2 + 1 < mem.length && view.getUint16(lpString1 + destEnd * 2, true) !== 0) {
            destEnd++;
        }

        let i = 0;
        while (lpString2 + i * 2 + 1 < mem.length && lpString1 + (destEnd + i) * 2 + 1 < mem.length) {
            const ch = view.getUint16(lpString2 + i * 2, true);
            view.setUint16(lpString1 + (destEnd + i) * 2, ch, true);
            if (ch === 0) break;
            i++;
        }
        return lpString1;
    },

    'lstrcmpA': (ctx, mem, args) => {
        const lpString1 = args[0];
        const lpString2 = args[1];
        if (!lpString1 && !lpString2) return 0;
        if (!lpString1) return -1;
        if (!lpString2) return 1;

        // Helper to read C string
        const readCStr = (ptr: number, maxLen = 64): string => {
            if (!ptr || ptr >= mem.length) return '<null>';
            let s = '';
            for (let i = 0; i < maxLen && ptr + i < mem.length; i++) {
                const c = mem[ptr + i];
                if (c === 0) break;
                s += String.fromCharCode(c);
            }
            return s;
        };

        let i = 0;
        while (lpString1 + i < mem.length && lpString2 + i < mem.length) {
            const c1 = mem[lpString1 + i];
            const c2 = mem[lpString2 + i];
            if (c1 !== c2) {
                const s1 = readCStr(lpString1);
                const s2 = readCStr(lpString2);
                if (s1.toLowerCase().includes('genrltxt') || s2.toLowerCase().includes('genrltxt') ||
                    s1.toLowerCase().includes('.lod') || s2.toLowerCase().includes('.lod') ||
                    s1.toLowerCase().includes('.txt') || s2.toLowerCase().includes('.txt')) {
                    Logger.log(LogCategory.KERNEL32, `lstrcmpA("${s1}", "${s2}") => ${c1 - c2}`);
                }
                return c1 - c2;
            }
            if (c1 === 0) break;
            i++;
        }
        const s1 = readCStr(lpString1);
        const s2 = readCStr(lpString2);
        if (s1.toLowerCase().includes('genrltxt') || s2.toLowerCase().includes('genrltxt') ||
            s1.toLowerCase().includes('.lod') || s2.toLowerCase().includes('.lod')) {
            Logger.log(LogCategory.KERNEL32, `lstrcmpA("${s1}", "${s2}") => 0 (MATCH!)`);
        }
        return 0;
    },

    'lstrcmpW': (ctx, mem, args) => {
        const lpString1 = args[0];
        const lpString2 = args[1];
        if (!lpString1 && !lpString2) return 0;
        if (!lpString1) return -1;
        if (!lpString2) return 1;

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        let i = 0;
        while (lpString1 + i * 2 + 1 < mem.length && lpString2 + i * 2 + 1 < mem.length) {
            const c1 = view.getUint16(lpString1 + i * 2, true);
            const c2 = view.getUint16(lpString2 + i * 2, true);
            if (c1 !== c2) return c1 - c2;
            if (c1 === 0) break;
            i++;
        }
        return 0;
    },

    'lstrcmpiA': (ctx, mem, args) => {
        const lpString1 = args[0];
        const lpString2 = args[1];
        if (!lpString1 && !lpString2) return 0;
        if (!lpString1) return -1;
        if (!lpString2) return 1;

        // Helper to read C string
        const readCStr = (ptr: number, maxLen = 64): string => {
            if (!ptr || ptr >= mem.length) return '<null>';
            let s = '';
            for (let i = 0; i < maxLen && ptr + i < mem.length; i++) {
                const c = mem[ptr + i];
                if (c === 0) break;
                s += String.fromCharCode(c);
            }
            return s;
        };

        let i = 0;
        while (lpString1 + i < mem.length && lpString2 + i < mem.length) {
            let c1 = mem[lpString1 + i];
            let c2 = mem[lpString2 + i];
            // Convert to lowercase for comparison
            if (c1 >= 0x41 && c1 <= 0x5A) c1 += 0x20;
            if (c2 >= 0x41 && c2 <= 0x5A) c2 += 0x20;
            if (c1 !== c2) {
                const s1 = readCStr(lpString1);
                const s2 = readCStr(lpString2);
                if (s1.toLowerCase().includes('genrltxt') || s2.toLowerCase().includes('genrltxt') ||
                    s1.toLowerCase().includes('.lod') || s2.toLowerCase().includes('.lod') ||
                    s1.toLowerCase().includes('.txt') || s2.toLowerCase().includes('.txt')) {
                    Logger.log(LogCategory.KERNEL32, `lstrcmpiA("${s1}", "${s2}") => ${c1 - c2}`);
                }
                return c1 - c2;
            }
            if (c1 === 0) break;
            i++;
        }
        const s1 = readCStr(lpString1);
        const s2 = readCStr(lpString2);
        if (s1.toLowerCase().includes('genrltxt') || s2.toLowerCase().includes('genrltxt') ||
            s1.toLowerCase().includes('.lod') || s2.toLowerCase().includes('.lod')) {
            Logger.log(LogCategory.KERNEL32, `lstrcmpiA("${s1}", "${s2}") => 0 (MATCH!)`);
        }
        return 0;
    },

    'lstrcmpiW': (ctx, mem, args) => {
        const lpString1 = args[0];
        const lpString2 = args[1];
        if (!lpString1 && !lpString2) return 0;
        if (!lpString1) return -1;
        if (!lpString2) return 1;

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        let i = 0;
        while (lpString1 + i * 2 + 1 < mem.length && lpString2 + i * 2 + 1 < mem.length) {
            let c1 = view.getUint16(lpString1 + i * 2, true);
            let c2 = view.getUint16(lpString2 + i * 2, true);
            // Convert to lowercase for comparison
            if (c1 >= 0x41 && c1 <= 0x5A) c1 += 0x20;
            if (c2 >= 0x41 && c2 <= 0x5A) c2 += 0x20;
            if (c1 !== c2) return c1 - c2;
            if (c1 === 0) break;
            i++;
        }
        return 0;
    },

    // DisableThreadLibraryCalls - prevents DLL_THREAD_ATTACH/DETACH notifications
    'CompareStringA': (ctx, mem, args) => {
        const Locale = args[0];
        const dwCmpFlags = args[1];
        const lpString1 = args[2];
        const cchCount1 = args[3] | 0;
        const lpString2 = args[4];
        const cchCount2 = args[5] | 0;

        // CSTR_LESS_THAN = 1, CSTR_EQUAL = 2, CSTR_GREATER_THAN = 3
        if (lpString1 === 0 || lpString2 === 0) {
            Logger.warn(LogCategory.KERNEL32, 'CompareStringA: NULL string pointer');
            return 0; // Error
        }

        // Read strings
        const cpDecoder = getCodePageDecoder(EmulatorConfig.getInstance().ansiCodePage);
        const str1 = (cchCount1 === -1) ?
            Marshaler.readString(mem, lpString1) :
            cpDecoder.decode(asBufferSource(mem.subarray(lpString1, lpString1 + cchCount1)));
        const str2 = (cchCount2 === -1) ?
            Marshaler.readString(mem, lpString2) :
            cpDecoder.decode(asBufferSource(mem.subarray(lpString2, lpString2 + cchCount2)));

        Logger.verbose(LogCategory.KERNEL32, `CompareStringA(locale=0x${Locale.toString(16)}, flags=0x${dwCmpFlags.toString(16)}, str1="${str1}", str2="${str2}")`);

        // Apply flags
        const NORM_IGNORECASE = 0x00000001;
        let s1 = str1;
        let s2 = str2;
        if (dwCmpFlags & NORM_IGNORECASE) {
            s1 = str1.toLowerCase();
            s2 = str2.toLowerCase();
        }

        // Compare
        if (s1 < s2) return 1; // CSTR_LESS_THAN
        if (s1 > s2) return 3; // CSTR_GREATER_THAN
        return 2; // CSTR_EQUAL
    },

    'CompareStringW': (ctx, mem, args) => {
        const Locale = args[0];
        const dwCmpFlags = args[1];
        const lpString1 = args[2];
        const cchCount1 = args[3] | 0;
        const lpString2 = args[4];
        const cchCount2 = args[5] | 0;

        // CSTR_LESS_THAN = 1, CSTR_EQUAL = 2, CSTR_GREATER_THAN = 3
        if (lpString1 === 0 || lpString2 === 0) {
            Logger.warn(LogCategory.KERNEL32, 'CompareStringW: NULL string pointer');
            return 0; // Error
        }

        // Read wide strings
        const str1 = (cchCount1 === -1) ?
            Marshaler.readWideString(mem, lpString1) :
            (() => {
                let s = "";
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                const count = Math.min(cchCount1, (mem.length - lpString1) / 2);
                for (let i = 0; i < count; i++) {
                    s += String.fromCharCode(view.getUint16(lpString1 + i * 2, true));
                }
                return s;
            })();
        const str2 = (cchCount2 === -1) ?
            Marshaler.readWideString(mem, lpString2) :
            (() => {
                let s = "";
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                const count = Math.min(cchCount2, (mem.length - lpString2) / 2);
                for (let i = 0; i < count; i++) {
                    s += String.fromCharCode(view.getUint16(lpString2 + i * 2, true));
                }
                return s;
            })();

        Logger.verbose(LogCategory.KERNEL32, `CompareStringW(locale=0x${Locale.toString(16)}, flags=0x${dwCmpFlags.toString(16)}, str1="${str1}", str2="${str2}")`);

        // Apply flags
        const NORM_IGNORECASE = 0x00000001;
        let s1 = str1;
        let s2 = str2;
        if (dwCmpFlags & NORM_IGNORECASE) {
            s1 = str1.toLowerCase();
            s2 = str2.toLowerCase();
        }

        // Compare
        if (s1 < s2) return 1; // CSTR_LESS_THAN
        if (s1 > s2) return 3; // CSTR_GREATER_THAN
        return 2; // CSTR_EQUAL
    },

    'CompareStringEx': (ctx, mem, args) => {
        const lpLocaleName = args[0];
        const dwCmpFlags = args[1] >>> 0;
        const lpString1 = args[2];
        const cchCount1 = args[3] | 0;
        const lpString2 = args[4];
        const cchCount2 = args[5] | 0;
        if (!lpString1 || !lpString2) return 0;

        const str1 = cchCount1 === -1
            ? Marshaler.readWideString(mem, lpString1)
            : Marshaler.readWideString(mem, lpString1).slice(0, Math.max(0, cchCount1));
        const str2 = cchCount2 === -1
            ? Marshaler.readWideString(mem, lpString2)
            : Marshaler.readWideString(mem, lpString2).slice(0, Math.max(0, cchCount2));

        const NORM_IGNORECASE = 0x00000001;
        const s1 = (dwCmpFlags & NORM_IGNORECASE) ? str1.toLowerCase() : str1;
        const s2 = (dwCmpFlags & NORM_IGNORECASE) ? str2.toLowerCase() : str2;

        if (s1 < s2) return 1; // CSTR_LESS_THAN
        if (s1 > s2) return 3; // CSTR_GREATER_THAN
        return 2; // CSTR_EQUAL
    },

    'DisableThreadLibraryCalls': (ctx, mem, args) => {
        const hModule = args[0];
        Logger.verbose(LogCategory.KERNEL32, `DisableThreadLibraryCalls(hModule=0x${hModule.toString(16)})`);
        System.getInstance().scheduler.dllNotify.disableThreadLibraryCalls(hModule >>> 0);
        return 1; // TRUE = success
    },

    // ==================== Profile (INI file) Functions ====================
    // Moved to kernel32/profile.ts with full INI parsing implementation

    // BOOL GetStringTypeExA(LCID, DWORD, LPCSTR, int, LPWORD) is GetStringTypeA itself.
    'GetStringTypeExA': (ctx, mem, args) => exports['GetStringTypeA']!(ctx, mem, args),

    // lstrcpynA - copies a string with length limit
    'lstrcpynA': (ctx, mem, args) => {
        const lpString1 = args[0];  // LPSTR - destination buffer
        const lpString2 = args[1];  // LPCSTR - source string
        const iMaxLength = args[2]; // int - maximum number of characters to copy

        if (!lpString1 || !lpString2 || iMaxLength <= 0) {
            return lpString1;
        }

        Logger.verbose(LogCategory.KERNEL32,
            `lstrcpynA(dest=0x${lpString1.toString(16)}, src=0x${lpString2.toString(16)}, maxLen=${iMaxLength})`);

        let i = 0;
        // Copy up to (iMaxLength - 1) characters
        while (i < iMaxLength - 1 && lpString2 + i < mem.length && lpString1 + i < mem.length) {
            const ch = mem[lpString2 + i];
            mem[lpString1 + i] = ch;
            if (ch === 0) {
                // Null terminator found
                return lpString1;
            }
            i++;
        }

        // Null terminate
        if (lpString1 + i < mem.length) {
            mem[lpString1 + i] = 0;
        }

        return lpString1;
    },

    // lstrcpynW - copies a wide string with a character limit
    // LPWSTR lstrcpynW(LPWSTR lpString1, LPCWSTR lpString2, int iMaxLength)
    // iMaxLength is in WCHARs (not bytes). Always null-terminates when iMaxLength > 0.
    'lstrcpynW': (ctx, mem, args) => {
        const lpString1 = args[0];  // LPWSTR - destination buffer
        const lpString2 = args[1];  // LPCWSTR - source string
        const iMaxLength = args[2]; // int - max WCHARs to write (including null terminator)

        if (!lpString1 || !lpString2 || iMaxLength <= 0) {
            return lpString1;
        }

        Logger.verbose(LogCategory.KERNEL32,
            `lstrcpynW(dest=0x${lpString1.toString(16)}, src=0x${lpString2.toString(16)}, maxLen=${iMaxLength})`);

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        let i = 0;
        // Copy up to (iMaxLength - 1) wide characters
        while (i < iMaxLength - 1 &&
               lpString2 + i * 2 + 1 < mem.length &&
               lpString1 + i * 2 + 1 < mem.length) {
            const ch = view.getUint16(lpString2 + i * 2, true);
            view.setUint16(lpString1 + i * 2, ch, true);
            if (ch === 0) {
                // Null terminator already written — done
                return lpString1;
            }
            i++;
        }

        // Always null-terminate
        if (lpString1 + i * 2 + 1 < mem.length) {
            view.setUint16(lpString1 + i * 2, 0, true);
        }

        return lpString1;
    },

    // BOOL GetStringTypeExW(LCID, DWORD, LPCWSTR, int, LPWORD): GetStringTypeW; Unicode
    // classification does not depend on the locale.
    'GetStringTypeExW': (_ctx, mem, args) => stringTypeW(mem, args[1]!, args[2]!, args[3]! | 0, args[4]!),
};

// ============================================================================
// Pre-built fast-path caches (built once at module load time)
// ============================================================================

// CT_CTYPE1 LUT for all 65536 Unicode codepoints — avoids per-char branches in GetStringTypeW
const _ctype1LUT: Uint16Array = (() => {
    const t = new Uint16Array(65536);
    for (let c = 0; c < 65536; c++) {
        let v = 0;
        // ASCII block
        if (c >= 0x41 && c <= 0x5A) v |= 0x0101; // C1_UPPER | C1_ALPHA
        if (c >= 0x61 && c <= 0x7A) v |= 0x0102; // C1_LOWER | C1_ALPHA
        if (c >= 0x30 && c <= 0x39) v |= 0x0084; // C1_DIGIT | C1_XDIGIT
        if ((c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66)) v |= 0x0080; // C1_XDIGIT
        if (c === 0x20 || c === 0x09) v |= 0x0048; // C1_SPACE | C1_BLANK
        if (c >= 0x0A && c <= 0x0D) v |= 0x0008;  // C1_SPACE (LF/VT/FF/CR)
        if (c < 0x20 || c === 0x7F) v |= 0x0020;  // C1_CNTRL
        if ((c >= 0x21 && c <= 0x2F) || (c >= 0x3A && c <= 0x40) ||
            (c >= 0x5B && c <= 0x60) || (c >= 0x7B && c <= 0x7E)) v |= 0x0010; // C1_PUNCT
        // Latin-1 supplement (0x80-0xBF and the two signs among the letters)
        if (c >= 0x80 && c <= 0x9F) v |= 0x0020; // C1_CNTRL
        if (c === 0xA0) v |= 0x0048;
        if ((c >= 0xA1 && c <= 0xBF) || c === 0xD7 || c === 0xF7) v |= 0x0010;
        if (c === 0xB2 || c === 0xB3 || c === 0xB9) v |= 0x0004; // superscript digits
        // Latin-1 supplement (0xC0-0xFF)
        if ((c >= 0xC0 && c <= 0xD6) || (c >= 0xD8 && c <= 0xDE)) v |= 0x0101; // C1_UPPER
        if ((c >= 0xE0 && c <= 0xF6) || (c >= 0xF8 && c <= 0xFF) || c === 0xDF) v |= 0x0102; // C1_LOWER
        // Basic Multilingual Plane letter ranges
        if ((c >= 0x0100 && c <= 0x024F) || (c >= 0x0370 && c <= 0x03FF) ||
            (c >= 0x0400 && c <= 0x04FF)) v |= 0x0100; // C1_ALPHA (Latin Extended, Greek, Cyrillic)
        t[c] = v;
    }
    return t;
})();

/** The CT_CTYPE1 bits of a UTF-16 unit. */
export const characterType = (unit: number): number => _ctype1LUT[unit & 0xffff]!;

/**
 * GetStringTypeW: one WORD of CT_CTYPE1/2/3 bits per source character; -1 counts through
 * the terminator. CT_CTYPE1 is the same LUT the fast path answers from, so the two tiers
 * cannot classify a character differently.
 */
function stringTypeW(mem: Uint8Array, infoType: number, src: number, cch: number, dst: number): number {
    if (!src) { setLastError(ERROR_INVALID_PARAMETER); return 0; }
    if (infoType !== 1 && infoType !== 2 && infoType !== 4) { setLastError(ERROR_INVALID_PARAMETER); return 0; }
    const count = cch === -1 ? Marshaler.readWideString(mem, src).length + 1 : cch;
    if (count <= 0) return 1;
    if (!dst) { setLastError(ERROR_INVALID_PARAMETER); return 0; }
    const types = new Uint8Array(count * 2);
    for (let i = 0; i < count; i++) {
        const c = Mem.readUint16(src + i * 2) ?? 0;
        let type = 0;
        if (infoType === 1) {
            type = _ctype1LUT[c]!;
        } else if (infoType === 2) {
            if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) type = 0x0001; // C2_LEFTTORIGHT
            else if (c >= 0x30 && c <= 0x39) type = 0x0003;                          // C2_EUROPENUMBER
            else if (c === 0x20) type = 0x000a;                                       // C2_WHITESPACE
            else if (c < 0x20) type = 0x000b;                                         // C2_OTHERNEUTRAL
        } else if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || (c >= 0xc0 && c <= 0xff)) {
            type = 0x8000;                                                            // C3_ALPHA
        }
        types[i * 2] = type & 0xff;
        types[i * 2 + 1] = type >> 8;
    }
    Mem.writeBytes(dst, types);
    return 1;
}

const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_INVALID_FLAGS = 1004;
const ERROR_NO_UNICODE_TRANSLATION = 1113;

/** The three tiers of these functions (thunk, JS fast path, inline x86 stub) must agree on
 *  the FAILURE contract as well as the answer: the stub declines a too-small buffer because
 *  last-error is JS-side state, and a tier that then truncates and reports success turns
 *  that decline into a silent divergence. */
function setLastError(code: number): void {
    System.getInstance().scheduler.setLastError(code);
}

/** get_locale_info's copy-out for a resolved locale, W form: `cch` counts WCHARs. */
function getLocaleInfoWFor(mem: Uint8Array, entry: LocaleEntry, lcType: number, buf: number, cch: number): number {
    const value = localeInfo(entry, lcType);
    if (value === undefined) {
        Logger.verbose(LogCategory.KERNEL32,
            `GetLocaleInfo(${entry.name || 'invariant'}, lcType=0x${lcType.toString(16)}) — no such LCTYPE`);
        setLastError(ERROR_INVALID_FLAGS);
        return 0;
    }
    if (lcType & LOCALE_RETURN_NUMBER) {
        // locale_return_data refuses RETURN_NUMBER: only numeric types have a DWORD form.
        if (typeof value !== 'number') { setLastError(ERROR_INVALID_FLAGS); return 0; }
        if (cch === 0) return 2;
        if (cch < 2) { setLastError(ERROR_INSUFFICIENT_BUFFER); return 0; }
        new DataView(mem.buffer, mem.byteOffset, mem.byteLength).setUint32(buf, value >>> 0, true);
        return 2;
    }
    const data = localeWideData(lcType, value);
    if (cch === 0) return data.length;
    if (data.length > cch) { setLastError(ERROR_INSUFFICIENT_BUFFER); return 0; }
    const bytes = new Uint8Array(data.length * 2);
    for (let i = 0; i < data.length; i++) {
        const c = data.charCodeAt(i);
        bytes[i * 2] = c & 0xff;
        bytes[i * 2 + 1] = c >> 8;
    }
    mem.set(bytes, buf);
    return data.length;
}

/** A 4-byte LPBOOL destination must sit wholly inside guest RAM before anything writes it. */
function validGuestDword(mem8: Uint8Array, ptr: number): boolean {
    return ptr > 0 && ptr + 4 <= mem8.length;
}


/**
 * Win32 case mapping is SIMPLE case mapping: one code point in, one out, length preserved.
 * JS `toUpperCase`/`toLowerCase` implement Unicode FULL case mapping, which expands
 * ß → "SS", ﬁ → "FI", ŉ → "ʼN". LCMapString/CharUpper do none of that — a caller that
 * sized its destination from the source length is entitled to have it fit.
 *
 * So: take the JS mapping where it is one character, and where it is not, fall back to the
 * code point itself. That fallback IS the simple mapping for every code point whose full
 * mapping expands — except the one below, where the simple mapping is a different single
 * character that JS never exposes.
 */
const SIMPLE_CASE_EXCEPTIONS: ReadonlyArray<readonly [number, number, number]> = [
    // [code point, simple lowercase, simple uppercase]
    [0x0130, 0x0069, 0x0130],  // LATIN CAPITAL LETTER I WITH DOT ABOVE
];

const _caseLut: (Uint16Array | null)[] = [null, null];

function caseMapLut(upper: boolean): Uint16Array {
    const idx = upper ? 1 : 0;
    let lut = _caseLut[idx];
    if (lut) return lut;
    lut = new Uint16Array(65536);
    for (let c = 0; c < 65536; c++) {
        const ch = String.fromCharCode(c);
        const m = upper ? ch.toUpperCase() : ch.toLowerCase();
        lut[c] = m.length === 1 ? m.charCodeAt(0) : c;
    }
    for (const [cp, lower, upperCp] of SIMPLE_CASE_EXCEPTIONS) lut[cp] = upper ? upperCp : lower;
    _caseLut[idx] = lut;
    return lut;
}

/** The one definition of Win32 case mapping, shared by the thunk and its fast path. */
function mapCaseSimple(src: string, upper: boolean): string {
    const lut = caseMapLut(upper);
    let out = "";
    for (let i = 0; i < src.length; i++) out += String.fromCharCode(lut[src.charCodeAt(i)]!);
    return out;
}

/** LCMapStringW's copy-out: exactly the mapped source, NUL included only when cchSrc = -1
 *  counted one. The CRT's _tolower maps ONE character with cchSrc = cchDest = 1, so a
 *  writer that reserves a terminator slot hands it back L'\0' for every capital. */
function writeCaseMappedW(mem: Uint8Array, lpDestStr: number, cchDest: number, mapped: string, withNul: boolean): number {
    const outLen = mapped.length + (withNul ? 1 : 0);
    if (cchDest < 0) { setLastError(ERROR_INVALID_PARAMETER); return 0; }
    if (cchDest === 0) return outLen;
    if (cchDest < outLen) { setLastError(ERROR_INSUFFICIENT_BUFFER); return 0; }
    if (!lpDestStr || lpDestStr + outLen * 2 > mem.length) { setLastError(ERROR_INVALID_PARAMETER); return 0; }
    for (let i = 0; i < outLen; i++) {
        if (!Mem.writeUint16(lpDestStr + i * 2, i < mapped.length ? mapped.charCodeAt(i) : 0)) {
            setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
    }
    return outLen;
}

/** Why the MultiByteToWideChar fast path handed a call back to the full thunk. A thunk
 *  whose fast path silently never fires looks exactly like one that is inherently slow;
 *  these counters tell the two apart. Read via the `localeFastPath` harness verb. */
export const localeFastPathStats = {
    mbtwcFast: 0,
    mbtwcSlow: 0,
    /** Characters converted, and the length distribution. Cost per call is proportional to
     *  length, so "many short strings" (a per-call overhead problem, fixable only by moving
     *  the boundary) and "few long strings" (a loop problem, fixable by moving the loop into
     *  WASM) need opposite work — and a profiler's per-call average cannot tell them apart. */
    mbtwcChars: 0,
    mbtwcMaxChars: 0,
    /** Conversions whose destination could not hold the result. Win32 fails these with
     *  ERROR_INSUFFICIENT_BUFFER; a silently truncated string is a different program. */
    mbtwcTruncated: 0,
    /** Buckets: <=8, <=32, <=128, <=512, <=4096, more. */
    mbtwcLenHist: new Uint32Array(6),
    /** Return addresses seen at the fast path, counted. Armed on demand: a Map write per
     *  call is not something a hot path carries for free. */
    callerCensus: null as Map<number, number> | null,
    /** Full-thunk entries. mbtwcThunk - mbtwcSlow = calls that never reached the fast path. */
    mbtwcThunk: 0,
    /** Bail counts by reason. */
    mbtwcBail: { multiByteCodePage: 0, badRange: 0, negativeLength: 0 } as Record<string, number>,
    lastCodePage: 0,
    /** WideCharToMultiByte declines by reason. The fast path covers only the plainly
     *  representable case, so a large decline count is not a broken tier — but which
     *  reason dominates decides whether the fix is a wider LUT or a wider contract. */
    wctmbFast: 0,
    wctmbBail: { flagsOrDefaultChar: 0, badLength: 0, noCodePageLut: 0, unrepresentable: 0, badDest: 0 } as Record<string, number>,
    lcmapFast: 0,
    lcmapDeclined: 0,
    /** LCMapStringW declines past the flag check, by reason. `lcmapDeclined` alone says
     *  only that the FLAGS were servable, which is a different question from why the rest
     *  still reach the thunk. */
    lcmapBail: { badLength: 0, srcOutOfRange: 0 } as Record<string, number>,
    /** LCTYPE words seen at GetLocaleInfoW, counted. A call COUNT says the guest asks a lot;
     *  only the type distribution says whether it is re-reading one fixed set per operation
     *  (a caller-side cache that is not working) or genuinely asking different questions. */
    glinfoTypes: new Map<number, number>(),
    glinfoCalls: 0,
    /** Flag words seen at LCMapStringW, counted — the fast path covers only plain
     *  lower/upper, and guessing which combination the CRT actually passes is how a fast
     *  path ends up never firing while looking implemented. */
    lcmapFlags: new Map<number, number>(),
    reset(): void {
        this.mbtwcFast = 0;
        this.mbtwcSlow = 0;
        this.mbtwcThunk = 0;
        this.mbtwcChars = 0;
        this.mbtwcMaxChars = 0;
        this.mbtwcTruncated = 0;
        this.mbtwcLenHist.fill(0);
        this.wctmbFast = 0;
        for (const k of Object.keys(this.wctmbBail)) this.wctmbBail[k] = 0;
        this.lcmapFast = 0;
        this.lcmapDeclined = 0;
        for (const k of Object.keys(this.lcmapBail)) this.lcmapBail[k] = 0;
        this.glinfoTypes.clear();
        this.glinfoCalls = 0;
        this.lcmapFlags.clear();
        this.callerCensus?.clear();
        for (const k of Object.keys(this.mbtwcBail)) this.mbtwcBail[k] = 0;
    },
};

/**
 * CPINFO: DWORD MaxCharSize, BYTE DefaultChar[2], BYTE LeadByte[12].
 * MaxCharSize is what a caller sizes its conversion buffers by, so answering 1 for a
 * multi-byte page is not conservative — it makes the caller allocate too little.
 */
const CPINFO_SIZE = 18;
// @transient(constant table)
const DBCS_CODE_PAGES = new Set([932, 936, 949, 950, 1361]);

/** CP_ACP/CP_OEMCP/CP_THREAD_ACP are indirections, not code pages; resolve them first. */
function resolveCodePage(codePage: number): number {
    const config = EmulatorConfig.getInstance();
    switch (codePage) {
        case 0: /* CP_ACP */
        case 3: /* CP_THREAD_ACP */
            return config.ansiCodePage;
        case 1: /* CP_OEMCP */
            return config.oemCodePage;
        default:
            return codePage;
    }
}

const isLeadByte = (codePage: number, byte: number): number =>
    doubleBytePage(resolveCodePage(codePage >>> 0))?.isLead(byte & 0xFF) ? 1 : 0;

const WC_ERR_INVALID_CHARS = 0x80;
/** WC_DISCARDNS, WC_SEPCHARS, WC_DEFAULTCHAR, WC_COMPOSITECHECK, WC_NO_BEST_FIT_CHARS. */
const WC_FLAGS = 0x10 | 0x20 | 0x40 | 0x200 | 0x400;
const MB_ERR_INVALID_CHARS = 8;
/** MB_PRECOMPOSED and MB_COMPOSITE, which exclude each other. */
const MB_FORMS = 1 | 2;
/** The two forms, MB_USEGLYPHCHARS, MB_ERR_INVALID_CHARS. */
const MB_FLAGS = MB_FORMS | 4 | MB_ERR_INVALID_CHARS;

/** The character at lpDefaultChar: one byte, or two when the first one is a lead byte. */
function defaultCharacter(mem: Uint8Array, lpDefaultChar: number, page: DoubleBytePage): number {
    if (lpDefaultChar <= 0 || lpDefaultChar >= mem.length) return 0x3F;
    const first = mem[lpDefaultChar]!, second = mem[lpDefaultChar + 1] ?? 0;
    return page.isLead(first) && second ? first << 8 | second : first;
}

/** Did `text` come out of `bytes` without a replacement? */
function isValidText(bytes: Uint8Array, text: string, codePage: number): boolean {
    const page = doubleBytePage(codePage);
    if (page) return page.isValid(bytes);
    if (!text.includes('\uFFFD')) return true;
    // UTF-8 can also carry the replacement character itself.
    if (codePage !== 65001) return false;
    try {
        new TextDecoder('utf-8', { fatal: true }).decode(asBufferSource(bytes));
        return true;
    } catch {
        return false;
    }
}

function maxCharSizeFor(codePage: number): number {
    if (DBCS_CODE_PAGES.has(codePage)) return 2;
    if (codePage === 65001) return 4; // CP_UTF8
    if (codePage === 65000) return 5; // CP_UTF7
    if (codePage === 54936) return 4; // GB18030
    return 1;
}

/** Writes the whole 18-byte CPINFO. The caller owns the bounds check. */
function writeCPInfo(view: DataView, mem: Uint8Array, lpCPInfo: number, codePage: number): void {
    const page = resolveCodePage(codePage);
    view.setUint32(lpCPInfo, maxCharSizeFor(page), true);
    view.setUint8(lpCPInfo + 4, 0x3F);
    mem.fill(0, lpCPInfo + 5, lpCPInfo + CPINFO_SIZE);
    doubleBytePage(page)?.leadRanges.forEach((range, i) => mem.set(range, lpCPInfo + 6 + i * 2));
}

// ============================================================================
// Fast path registrations for high-call-rate locale/string functions
// ============================================================================
export function registerFastPathLocaleFunctions(dispatcher: HleDispatcher): void {
    if (!dispatcher || typeof dispatcher.registerFastPath !== 'function') return;

    ensureLocaleCache();

    // -------------------------------------------------------------------------
    // GetLocaleInfoW — 850K calls/session (CRT reads ANSI CP, decimal sep, etc.)
    // Stack (stdcall @16): [esp+4]=locale [esp+8]=lcType [esp+12]=lpLCData [esp+16]=cchData
    // -------------------------------------------------------------------------
    dispatcher.registerFastPath('kernel32', 'GetLocaleInfoW', (esp: number, dv: DataView, rawMem8: Uint8Array): number | null => {
        // The fast-path tier is handed a plain view already (ThunkDispatcher.cachedMem8Plain),
        // so this no longer unwraps anything — it registers the borrow with the stale-view
        // guard, which is what `dbg.memGuard(true)` reads. These loops walk tens of millions
        // of bytes over a load, and per-BYTE through v86's Proxy is ~13x slower.
        const mem8 = borrowGuestMemory(rawMem8);
        if (esp + 20 > mem8.length) return null;
        const view = dv ?? new DataView(mem8.buffer, mem8.byteOffset, mem8.byteLength);
        if (_localeWCache === null) ensureLocaleCache();

        // The cache holds the process locale; any other LCID is the thunk's.
        if (!_localeFastLcids!.has(view.getUint32(esp + 4, true))) return null;
        const lcType   = view.getUint32(esp + 8, true);
        const lpLCData = view.getUint32(esp + 12, true);
        const cchData  = view.getInt32(esp + 16, true);
        // Genitive month names are not cached.
        if (lcType & LOCALE_RETURN_GENITIVE_NAMES) return null;

        localeFastPathStats.glinfoCalls++;
        {
            const m = localeFastPathStats.glinfoTypes;
            if (m.size < 128 || m.has(lcType)) m.set(lcType, (m.get(lcType) ?? 0) + 1);
        }

        const cleanType = lcType & 0xFFFF;

        // The failure half of the contract, identical to the thunk's: a negative count is
        // ERROR_INVALID_PARAMETER (and `Math.min(required, -1)` is a NEGATIVE byte count,
        // which subarray reads as "all but the last two bytes" — a write into an unsized
        // buffer), an unknown LCTYPE is ERROR_INVALID_FLAGS, a short buffer is
        // ERROR_INSUFFICIENT_BUFFER with nothing written.
        if (cchData < 0 || (cchData > 0 && !lpLCData)) {
            setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        const cached = cleanType < LOCALE_CACHE_SIZE ? _localeWCache!.get(cleanType) : undefined;
        if (cached === undefined) {
            setLastError(ERROR_INVALID_FLAGS);
            return 0;
        }

        if (lcType & LOCALE_RETURN_NUMBER) {
            if (!_localeIsNumber![cleanType]) { setLastError(ERROR_INVALID_FLAGS); return 0; }
            if (cchData === 0) return 2;
            if (cchData < 2) { setLastError(ERROR_INSUFFICIENT_BUFFER); return 0; }
            if (lpLCData + 4 > mem8.length) return null;
            view.setUint32(lpLCData, _localeWNumCache![cleanType]!, true);
            return 2;
        }

        const requiredChars = cached.length >>> 1; // WCHARs incl. null
        if (cchData === 0) return requiredChars;
        if (requiredChars > cchData) { setLastError(ERROR_INSUFFICIENT_BUFFER); return 0; }

        const toWriteBytes = requiredChars << 1;
        if (lpLCData + toWriteBytes > mem8.length) return null;
        mem8.set(cached, lpLCData);
        return requiredChars;
    }, { trivial: true });

    // -------------------------------------------------------------------------
    // GetLocaleInfoA — the W answer in the process ANSI page, pre-encoded
    // Stack (stdcall @16): [esp+4]=locale [esp+8]=lcType [esp+12]=lpLCData [esp+16]=cchData
    // -------------------------------------------------------------------------
    dispatcher.registerFastPath('kernel32', 'GetLocaleInfoA', (esp: number, dv: DataView, rawMem8: Uint8Array): number | null => {
        // The fast-path tier is handed a plain view already (ThunkDispatcher.cachedMem8Plain),
        // so this no longer unwraps anything — it registers the borrow with the stale-view
        // guard, which is what `dbg.memGuard(true)` reads. These loops walk tens of millions
        // of bytes over a load, and per-BYTE through v86's Proxy is ~13x slower.
        const mem8 = borrowGuestMemory(rawMem8);
        if (esp + 20 > mem8.length) return null;
        const view = dv ?? new DataView(mem8.buffer, mem8.byteOffset, mem8.byteLength);
        if (_localeWCache === null) ensureLocaleCache();

        // The cache holds the process locale; any other LCID is the thunk's.
        if (!_localeFastLcids!.has(view.getUint32(esp + 4, true))) return null;
        const lcType   = view.getUint32(esp + 8, true);
        const lpLCData = view.getUint32(esp + 12, true);
        const cchData  = view.getInt32(esp + 16, true);
        const cleanType = lcType & 0xFFFF;
        // Genitive names (refused by A) and the binary FONTSIGNATURE copy stay JS-side.
        if ((lcType & LOCALE_RETURN_GENITIVE_NAMES) || cleanType === LOCALE_FONTSIGNATURE) return null;

        // Same contract as the thunk (see exports['GetLocaleInfoA']).
        if (cchData < 0 || (cchData > 0 && !lpLCData)) {
            setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }

        if (lcType & LOCALE_RETURN_NUMBER) {
            if (cleanType >= LOCALE_CACHE_SIZE || !_localeIsNumber![cleanType] || cleanType === LOCALE_SSHORTTIME) {
                setLastError(ERROR_INVALID_FLAGS);
                return 0;
            }
            const lenW = cchData >> 1;
            if (lenW === 0) return 4;
            if (lenW < 2) { setLastError(ERROR_INSUFFICIENT_BUFFER); return 0; }
            if (lpLCData + 4 > mem8.length) return null;
            view.setUint32(lpLCData, _localeWNumCache![cleanType]!, true);
            return 4;
        }

        const cached = cleanType < LOCALE_CACHE_SIZE ? _localeACache!.get(cleanType) : undefined;
        if (cached === undefined) {
            setLastError(ERROR_INVALID_FLAGS);
            return 0;
        }
        const required = cached.length; // bytes incl. NUL
        if (cchData === 0) return required;

        // WideCharToMultiByte fills what fits, then fails.
        const toWrite = Math.min(required, cchData);
        if (lpLCData + toWrite > mem8.length) return null;
        if (toWrite === required) mem8.set(cached, lpLCData);
        else for (let i = 0; i < toWrite; i++) mem8[lpLCData + i] = cached[i]!;
        if (required > cchData) { setLastError(ERROR_INSUFFICIENT_BUFFER); return 0; }
        return required;
    }, { trivial: true });

    // -------------------------------------------------------------------------
    // GetStringTypeW — 11K calls/session (CRT char classification)
    // Stack (stdcall @12): [esp+4]=dwInfoType [esp+8]=lpSrcStr [esp+12]=cchSrc [esp+16]=lpCharType
    // Note: 4 args = stdcall @16
    // -------------------------------------------------------------------------
    dispatcher.registerFastPath('kernel32', 'GetStringTypeW', (esp: number, dv: DataView, rawMem8: Uint8Array): number | null => {
        // The fast-path tier is handed a plain view already (ThunkDispatcher.cachedMem8Plain),
        // so this no longer unwraps anything — it registers the borrow with the stale-view
        // guard, which is what `dbg.memGuard(true)` reads. These loops walk tens of millions
        // of bytes over a load, and per-BYTE through v86's Proxy is ~13x slower.
        const mem8 = borrowGuestMemory(rawMem8);
        if (esp + 20 > mem8.length) return null;
        const view = dv ?? new DataView(mem8.buffer, mem8.byteOffset, mem8.byteLength);

        const dwInfoType = view.getUint32(esp + 4, true);
        const lpSrcStr   = view.getUint32(esp + 8, true);
        const cchSrc     = view.getInt32(esp + 12, true);
        const lpCharType = view.getUint32(esp + 16, true);

        if (!lpSrcStr || !lpCharType) return 0;
        // Only fast-path CT_CTYPE1 (most common); other types fall to slow path
        if (dwInfoType !== 1) return null;

        // Determine count
        let count: number;
        if (cchSrc === -1) {
            count = 0;
            while (lpSrcStr + count * 2 + 1 < mem8.length && view.getUint16(lpSrcStr + count * 2, true) !== 0) count++;
            count++; // include null terminator
        } else {
            count = cchSrc;
        }

        if (lpCharType + count * 2 > mem8.length || lpSrcStr + count * 2 > mem8.length) return null;

        for (let i = 0; i < count; i++) {
            const ch = view.getUint16(lpSrcStr + i * 2, true);
            view.setUint16(lpCharType + i * 2, _ctype1LUT[ch < 65536 ? ch : 0], true);
        }
        return 1; // TRUE
    }, { trivial: true });


    // -------------------------------------------------------------------------
    // LCMapStringW — the middle of the CRT's __crtLCMapStringA sandwich (A->W, map, W->A).
    // Only plain LCMAP_LOWERCASE / LCMAP_UPPERCASE, only where every character maps 1:1;
    // sort keys, normalisation and anything else go to the thunk.
    // -------------------------------------------------------------------------
    dispatcher.registerFastPath('kernel32', 'LCMapStringW', (esp: number, dv: DataView, rawMem8: Uint8Array): number | null => {
        const mem8 = borrowGuestMemory(rawMem8);
        if (esp + 28 > mem8.length) return null;
        const view = dv ?? new DataView(mem8.buffer, mem8.byteOffset, mem8.byteLength);

        const dwMapFlags = view.getUint32(esp + 8, true);
        const lpSrcStr = view.getUint32(esp + 12, true);
        const cchSrc = view.getInt32(esp + 16, true);
        const lpDestStr = view.getUint32(esp + 20, true);
        const cchDest = view.getInt32(esp + 24, true);

        if (!lpSrcStr) return 0;
        localeFastPathStats.lcmapFlags.set(dwMapFlags, (localeFastPathStats.lcmapFlags.get(dwMapFlags) ?? 0) + 1);
        const LCMAP_LOWERCASE = 0x100, LCMAP_UPPERCASE = 0x200;
        if (dwMapFlags !== LCMAP_LOWERCASE && dwMapFlags !== LCMAP_UPPERCASE) { localeFastPathStats.lcmapDeclined++; return null; }
        if (cchSrc < -1 || cchDest < 0) { localeFastPathStats.lcmapBail.badLength++; return null; }

        let srcLen: number;
        if (cchSrc === -1) {
            srcLen = 0;
            while (lpSrcStr + srcLen * 2 + 1 < mem8.length && view.getUint16(lpSrcStr + srcLen * 2, true) !== 0) srcLen++;
        } else {
            srcLen = Math.min(cchSrc, ((mem8.length - lpSrcStr) / 2) | 0);
        }
        if (lpSrcStr + srcLen * 2 > mem8.length) { localeFastPathStats.lcmapBail.srcOutOfRange++; return null; }

        const lut = caseMapLut(dwMapFlags === LCMAP_UPPERCASE);

        // Same contract as writeCaseMappedW; failures go to the thunk, which owns last-error.
        const withNul = cchSrc === -1;
        const outLen = srcLen + (withNul ? 1 : 0);
        if (cchDest === 0) return outLen;
        if (cchDest < outLen || !lpDestStr || lpDestStr + outLen * 2 > mem8.length) return null;
        for (let i = 0; i < srcLen; i++) {
            view.setUint16(lpDestStr + i * 2, lut[view.getUint16(lpSrcStr + i * 2, true)]!, true);
        }
        if (withNul) view.setUint16(lpDestStr + srcLen * 2, 0, true);
        localeFastPathStats.lcmapFast++;
        return outLen;
    }, { trivial: true });

    // -------------------------------------------------------------------------
    // MultiByteToWideChar — 226K calls/session
    // Stack (stdcall @24): [+4]=CodePage [+8]=dwFlags [+12]=lpMB [+16]=cbMB [+20]=lpWC [+24]=cchWC
    // Fast path covers CP_ACP/CP_OEMCP/1252 with cbMB=-1 (null-terminated) or positive length.
    // -------------------------------------------------------------------------
    dispatcher.registerFastPath('kernel32', 'MultiByteToWideChar', (esp: number, dv: DataView, rawMem8: Uint8Array): number | null => {
        // The fast-path tier is handed a plain view already (ThunkDispatcher.cachedMem8Plain),
        // so this no longer unwraps anything — it registers the borrow with the stale-view
        // guard, which is what `dbg.memGuard(true)` reads. These loops walk tens of millions
        // of bytes over a load, and per-BYTE through v86's Proxy is ~13x slower.
        const mem8 = borrowGuestMemory(rawMem8);
        if (esp + 28 > mem8.length) return null;
        const view = dv ?? new DataView(mem8.buffer, mem8.byteOffset, mem8.byteLength);

        const codePage  = view.getUint32(esp + 4, true);
        const dwFlags   = view.getUint32(esp + 8, true);
        const lpMB      = view.getUint32(esp + 12, true);
        const cbMB      = view.getInt32(esp + 16, true);
        const lpWC      = view.getUint32(esp + 20, true);
        const cchWC     = view.getInt32(esp + 24, true);

        if (!lpMB || cbMB === 0 || (!lpWC && cchWC) || cchWC < 0) {
            setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }

        // Any single-byte code page is a 256-entry table (built once from that page's own
        // decoder); UTF-8 keeps its ASCII-subset path below. Naming individual pages here
        // is what left every non-Western title on the allocating slow path.
        const config = EmulatorConfig.getInstance();
        const effectiveCp = codePage === 0 ? config.ansiCodePage
                          : codePage === 1 ? config.oemCodePage
                          : codePage;
        localeFastPathStats.lastCodePage = effectiveCp;
        const cpLut = effectiveCp === 65001 ? null : codePageToUnicodeLut(effectiveCp);
        if (!cpLut && effectiveCp !== 65001) {
            localeFastPathStats.mbtwcBail.multiByteCodePage++;
            localeFastPathStats.mbtwcSlow++;
            return null;
        }

        // Determine byte count
        let byteLen: number;
        const includeNull = cbMB === -1;
        if (includeNull) {
            byteLen = 0;
            while (lpMB + byteLen < mem8.length && mem8[lpMB + byteLen] !== 0) byteLen++;
            byteLen++; // include null
        } else {
            if (cbMB < 0) { localeFastPathStats.mbtwcBail.negativeLength++; localeFastPathStats.mbtwcSlow++; return null; }
            byteLen = Math.min(cbMB, mem8.length - lpMB);
        }

        // The thunk answers for text whose length or validity depends on the bytes.
        const strict = (dwFlags & MB_ERR_INVALID_CHARS) !== 0;
        if ((dwFlags & ~MB_FLAGS) || (dwFlags & MB_FORMS) === MB_FORMS) { localeFastPathStats.mbtwcSlow++; return null; }
        if (!cpLut || strict) {
            for (let i = 0; i < byteLen; i++) {
                const b = mem8[lpMB + i]!;
                if (cpLut ? cpLut[b] === 0xFFFD : b >= 0x80) { localeFastPathStats.mbtwcSlow++; return null; }
            }
        }

        const outLen = byteLen; // for single-byte CPs, 1 byte → 1 wchar
        if (cchWC === 0) { localeFastPathStats.mbtwcFast++; return outLen; }

        if (outLen > cchWC) { localeFastPathStats.mbtwcTruncated++; }
        const toWrite = Math.min(outLen, cchWC);
        if (lpWC + toWrite * 2 > mem8.length) {
            localeFastPathStats.mbtwcBail.badRange++; localeFastPathStats.mbtwcSlow++; return null;
        }

        if (cpLut) {
            for (let i = 0; i < toWrite; i++) {
                view.setUint16(lpWC + i * 2, cpLut[mem8[lpMB + i]!]!, true);
            }
        } else {
            // UTF-8, and all of it is ASCII.
            for (let i = 0; i < toWrite; i++) view.setUint16(lpWC + i * 2, mem8[lpMB + i]!, true);
        }
        // Win32 fills what fits and then FAILS (mbstowcs_sbcs) — the count is not a
        // success. The stub declines this case to here; answering it with a truncated
        // length would make the decline a silent divergence instead of a hand-off.
        if (outLen > cchWC) { setLastError(ERROR_INSUFFICIENT_BUFFER); localeFastPathStats.mbtwcFast++; return 0; }
        localeFastPathStats.mbtwcFast++;
        localeFastPathStats.mbtwcChars += toWrite;
        if (toWrite > localeFastPathStats.mbtwcMaxChars) localeFastPathStats.mbtwcMaxChars = toWrite;
        localeFastPathStats.mbtwcLenHist[
            toWrite <= 8 ? 0 : toWrite <= 32 ? 1 : toWrite <= 128 ? 2 : toWrite <= 512 ? 3 : toWrite <= 4096 ? 4 : 5
        ]!++;
        const census = localeFastPathStats.callerCensus;
        if (census !== null) {
            const ret = view.getUint32(esp, true);
            census.set(ret, (census.get(ret) ?? 0) + 1);
        }
        return toWrite;
    }, { trivial: true });

    // -------------------------------------------------------------------------
    // WideCharToMultiByte — 209K calls/session
    // Stack (stdcall @32): [+4]=CP [+8]=flags [+12]=lpWC [+16]=cchWC [+20]=lpMB [+24]=cbMB
    //                       [+28]=lpDefaultChar [+32]=lpUsedDefaultChar
    // Fast path: ASCII-only strings (all codepoints < 0x80), CP1252/OEMCP/ACP.
    // -------------------------------------------------------------------------
    dispatcher.registerFastPath('kernel32', 'WideCharToMultiByte', (esp: number, dv: DataView, rawMem8: Uint8Array): number | null => {
        // The slow path stays the source of truth for null-termination and code-page
        // semantics: this handles ONLY the plainly-representable case and hands back
        // anything else — a default char, a flag, or a code point the page cannot encode —
        // so it can never be the one that decides a subtle case.
        const mem8 = borrowGuestMemory(rawMem8);
        if (esp + 36 > mem8.length) return null;
        const view = dv ?? new DataView(mem8.buffer, mem8.byteOffset, mem8.byteLength);

        const codePage = view.getUint32(esp + 4, true);
        const dwFlags = view.getUint32(esp + 8, true);
        const lpWC = view.getUint32(esp + 12, true);
        const cchWC = view.getInt32(esp + 16, true);
        const lpMB = view.getUint32(esp + 20, true);
        const cbMB = view.getInt32(esp + 24, true);
        const lpDefaultChar = view.getUint32(esp + 28, true);
        const lpUsedDefaultChar = view.getUint32(esp + 32, true);

        if (!lpWC || cchWC === 0 || (!lpMB && cbMB) || cbMB < 0) {
            setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        if (dwFlags !== 0) { localeFastPathStats.wctmbBail.flagsOrDefaultChar++; return null; }
        // lpDefaultChar/lpUsedDefaultChar are servable here precisely BECAUSE this path
        // proves every code point is representable below: no substitution can occur, so
        // the default char is unused and the flag is FALSE. The write happens after that
        // proof, never before.
        if (lpUsedDefaultChar !== 0 && !validGuestDword(mem8, lpUsedDefaultChar)) {
            localeFastPathStats.wctmbBail.badDest++;
            return null;
        }
        if (cchWC < 0 && cchWC !== -1) { localeFastPathStats.wctmbBail.badLength++; return null; }

        const config = EmulatorConfig.getInstance();
        const effectiveCp = codePage === 0 ? config.ansiCodePage
                          : codePage === 1 ? config.oemCodePage
                          : codePage;
        const rev = codePageToByteLut(effectiveCp);
        if (!rev) { localeFastPathStats.wctmbBail.noCodePageLut++; return null; }

        // Source length in wchars, including the terminator when the guest passed -1.
        let count: number;
        if (cchWC === -1) {
            count = 0;
            while (lpWC + count * 2 + 1 < mem8.length && view.getUint16(lpWC + count * 2, true) !== 0) count++;
            count++; // the terminator is part of the conversion
        } else {
            count = cchWC;
        }
        if (lpWC + count * 2 > mem8.length) { localeFastPathStats.wctmbBail.badLength++; return null; }

        // Every code point must be representable, or the default-char rules apply and this
        // is not our case. Checked before writing anything.
        for (let i = 0; i < count; i++) {
            if (rev[view.getUint16(lpWC + i * 2, true)] === 0xffff) { localeFastPathStats.wctmbBail.unrepresentable++; return null; }
        }
        if (lpUsedDefaultChar !== 0) view.setUint32(lpUsedDefaultChar, 0, true);
        if (cbMB === 0) { localeFastPathStats.wctmbFast++; return count; }   // size query: single-byte page ⇒ one byte per wchar

        const toWrite = Math.min(count, cbMB);
        if (lpMB + toWrite > mem8.length) { localeFastPathStats.wctmbBail.badDest++; return null; }
        for (let i = 0; i < toWrite; i++) {
            mem8[lpMB + i] = rev[view.getUint16(lpWC + i * 2, true)]!;
        }
        localeFastPathStats.wctmbFast++;
        // Filled to cbMB, then failed: the Win32 contract (wcstombs_sbcs), and the case
        // the inline stub declines to this tier rather than fake last-error.
        if (count > cbMB) { setLastError(ERROR_INSUFFICIENT_BUFFER); return 0; }
        return toWrite;
    }, { trivial: true });

    // -------------------------------------------------------------------------
    // GetCPInfo — a pure function of the code page, re-asked per conversion by the CRT.
    // Stack (stdcall @8): [esp+4]=CodePage [esp+8]=lpCPInfo
    // -------------------------------------------------------------------------
    dispatcher.registerFastPath('kernel32', 'GetCPInfo', (esp: number, dv: DataView, rawMem8: Uint8Array): number | null => {
        const mem8 = borrowGuestMemory(rawMem8);
        if (esp + 12 > mem8.length) return null;
        const view = dv ?? new DataView(mem8.buffer, mem8.byteOffset, mem8.byteLength);
        const lpCPInfo = view.getUint32(esp + 8, true);
        if (!lpCPInfo || lpCPInfo + CPINFO_SIZE > mem8.length) return null;
        writeCPInfo(view, mem8, lpCPInfo, view.getUint32(esp + 4, true));
        return 1;
    }, { trivial: true });
}
