/** WGL_ARB_pixel_format and WGL_ARB_create_context, over the pixel formats gdi32 describes. */

import { Mem } from "../../core/memory/mem-accessor";
import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { wglPixelFormats, type WglPixelFormat } from "../gdi32/painting";
import { ERROR_INVALID_PARAMETER, requestedContextOffer, type ContextRequest, type GLContextOffer } from "./capabilities";

const ERROR_INVALID_DATA = 13;
const ERROR_INVALID_OPERATION = 4317;
const ERROR_INVALID_PIXEL_FORMAT = 2000;

const WGL_NUMBER_PIXEL_FORMATS = 0x2000;
const WGL_FULL_ACCELERATION = 0x2027;
const WGL_SWAP_COPY = 0x2029;
const WGL_SWAP_UNDEFINED = 0x202A;
const WGL_TYPE_RGBA = 0x202B;

interface PixelFormatAttribute {
    /** A request for the attribute gives its smallest acceptable value, not the exact one. */
    readonly minimum: boolean;
    value(format: WglPixelFormat): number;
}
const exactly = (value: PixelFormatAttribute["value"]): PixelFormatAttribute => ({ minimum: false, value });
const atLeast = (value: PixelFormatAttribute["value"]): PixelFormatAttribute => ({ minimum: true, value });
const absent = exactly(() => 0);
const none = atLeast(() => 0);

const PIXEL_FORMAT_ATTRIBUTES: Readonly<Record<number, PixelFormatAttribute>> = {
    0x2001: exactly(() => 1),                                                   // DRAW_TO_WINDOW
    0x2002: absent,                                                             // DRAW_TO_BITMAP
    0x2003: exactly(() => WGL_FULL_ACCELERATION),                               // ACCELERATION
    0x2004: absent, 0x2005: absent, 0x2006: absent,                             // NEED_PALETTE, NEED_SYSTEM_PALETTE, SWAP_LAYER_BUFFERS
    0x2007: exactly(f => f.doubleBuffer ? WGL_SWAP_COPY : WGL_SWAP_UNDEFINED),  // SWAP_METHOD
    0x2008: none, 0x2009: none,                                                 // NUMBER_OVERLAYS, NUMBER_UNDERLAYS
    0x200A: absent, 0x2037: absent, 0x2038: absent, 0x2039: absent, 0x203A: absent, 0x203B: absent, // TRANSPARENT and its values
    0x200C: absent, 0x200D: absent, 0x200E: absent,                             // SHARE_DEPTH, SHARE_STENCIL, SHARE_ACCUM
    0x200F: absent,                                                             // SUPPORT_GDI
    0x2010: exactly(() => 1),                                                   // SUPPORT_OPENGL
    0x2011: exactly(f => f.doubleBuffer ? 1 : 0),                               // DOUBLE_BUFFER
    0x2012: absent,                                                             // STEREO
    0x2013: exactly(() => WGL_TYPE_RGBA),                                       // PIXEL_TYPE
    0x2014: atLeast(f => f.colorBits),
    0x2015: atLeast(f => f.redBits), 0x2016: exactly(f => f.redShift),
    0x2017: atLeast(f => f.greenBits), 0x2018: exactly(f => f.greenShift),
    0x2019: atLeast(f => f.blueBits), 0x201A: exactly(f => f.blueShift),
    0x201B: atLeast(f => f.alphaBits), 0x201C: exactly(f => f.alphaShift),
    0x201D: none, 0x201E: none, 0x201F: none, 0x2020: none, 0x2021: none,       // ACCUM bits
    0x2022: atLeast(f => f.depthBits), 0x2023: atLeast(f => f.stencilBits),
    0x2024: none,                                                               // AUX_BUFFERS
    0x2041: none, 0x2042: none,                                                 // SAMPLE_BUFFERS, SAMPLES
};

/**
 * Formats that meet every request, those with the least surplus first, or null for an attribute
 * nobody knows. A request for zero bits says nothing about the surplus.
 */
export function matchPixelFormats(requests: readonly (readonly [attribute: number, value: number])[]): number[] | null {
    const matches: { index: number; surplus: number }[] = [];
    for (const [attribute] of requests) {
        if (attribute !== WGL_NUMBER_PIXEL_FORMATS && !PIXEL_FORMAT_ATTRIBUTES[attribute]) return null;
    }
    wglPixelFormats().forEach((format, i) => {
        let surplus = 0;
        for (const [attribute, wanted] of requests) {
            if (attribute === WGL_NUMBER_PIXEL_FORMATS) continue;
            const { minimum, value } = PIXEL_FORMAT_ATTRIBUTES[attribute];
            const have = value(format);
            if (minimum ? have < wanted : have !== wanted) return;
            if (minimum && wanted > 0) surplus += have - wanted;
        }
        matches.push({ index: i + 1, surplus });
    });
    return matches.sort((a, b) => a.surplus - b.surplus).map(({ index }) => index);
}

/** Pairs of a list that ends with a zero attribute. */
function readPairs(list: number, readValue: (address: number) => number | null): [number, number][] {
    const pairs: [number, number][] = [];
    for (let at = list; list; at += 8) {
        const attribute = Mem.readInt32(at);
        if (!attribute) break;
        pairs.push([attribute, readValue(at + 4) ?? 0]);
    }
    return pairs;
}

export function createWglArbExports(
    createContext: (hdc: number, offer: GLContextOffer) => number,
    isContext: (hglrc: number) => boolean,
    setLastError: (code: number) => void,
): Record<string, ThunkImplementation> {
    const fail = (code: number): number => {
        setLastError(code);
        return 0;
    };

    const queryAttributes = (args: ArrayLike<number>, write: (address: number, value: number) => boolean): number => {
        const formats = wglPixelFormats();
        const format = args[1] | 0, layer = args[2] | 0, count = args[3] >>> 0, attributes = args[4] >>> 0, values = args[5] >>> 0;
        for (let i = 0; i < count; i++) {
            const attribute = Mem.readInt32(attributes + i * 4) ?? 0;
            if (attribute === WGL_NUMBER_PIXEL_FORMATS) {
                write(values + i * 4, formats.length);
                continue;
            }
            if (format <= 0 || format > formats.length) return fail(ERROR_INVALID_PIXEL_FORMAT);
            const known = PIXEL_FORMAT_ATTRIBUTES[attribute];
            if (!known || layer !== 0) return fail(ERROR_INVALID_DATA);
            write(values + i * 4, known.value(formats[format - 1]));
        }
        return 1;
    };

    return {
        wglGetPixelFormatAttribivARB: (_c, _m, args) => queryAttributes(args, Mem.writeUint32.bind(Mem)),
        wglGetPixelFormatAttribfvARB: (_c, _m, args) => queryAttributes(args, Mem.writeFloat32.bind(Mem)),

        wglChoosePixelFormatARB: (_c, _m, args) => {
            const maxFormats = args[3] >>> 0, formats = args[4] >>> 0, countPtr = args[5] >>> 0;
            const matches = matchPixelFormats([
                ...readPairs(args[1] >>> 0, address => Mem.readInt32(address)),
                ...readPairs(args[2] >>> 0, address => Mem.readFloat32(address)),
            ]);
            if (!matches) return fail(ERROR_INVALID_DATA);
            const count = Math.min(maxFormats, matches.length);
            for (let i = 0; i < count; i++) Mem.writeUint32(formats + i * 4, matches[i]);
            if (countPtr) Mem.writeUint32(countPtr, count);
            return 1;
        },

        wglCreateContextAttribsARB: (_c, _m, args) => {
            const hdc = args[0] >>> 0, share = args[1] >>> 0;
            const request: ContextRequest = { major: 1, minor: 0, flags: 0, profile: 1 };
            for (const [attribute, value] of readPairs(args[2] >>> 0, address => Mem.readInt32(address))) {
                switch (attribute) {
                    case 0x2091: request.major = value; break;
                    case 0x2092: request.minor = value; break;
                    case 0x2093: if (value !== 0) return fail(ERROR_INVALID_PARAMETER); break; // LAYER_PLANE
                    case 0x2094: request.flags = value; break;
                    case 0x9126: request.profile = value; break;
                    default: return fail(ERROR_INVALID_PARAMETER);
                }
            }
            if (share && !isContext(share)) return fail(ERROR_INVALID_OPERATION);
            const offer = requestedContextOffer(request);
            return typeof offer === "number" ? fail(offer) : createContext(hdc, offer);
        },
    };
}
