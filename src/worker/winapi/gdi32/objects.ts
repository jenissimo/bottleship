import { fail, type SharedExport, type SharedExports } from "../guest";
import { BS_NULL, PS_INSIDEFRAME, PS_NULL, type DrawingAttributes, type GdiGuest } from "./device-context";
import { DASHES } from "./rasterizer";

const ERROR_INVALID_HANDLE = 6, ERROR_INVALID_PARAMETER = 87, CLR_INVALID = 0xffffffff;
const BS_SOLID = 0, BS_HATCHED = 2, BS_PATTERN = 3, HATCHES = 6, HS_API_MAX = 12;
const NULL_BRUSH = 5, NULL_PEN = 8, NO_OBJECT = 9, DC_PEN = 19;
const PS_STYLE_MASK = 15, PS_USERSTYLE = 7, PS_ALTERNATE = 8, PS_TYPE_MASK = 0xf0000, PS_GEOMETRIC = 0x10000;
/** A cosmetic pen counts its dashes in these. */
const STYLE_UNIT = 3, MOST_DASHES = 16;

function createPen(guest: GdiGuest, style: number, width: number, color: number): number {
    if (style === PS_NULL) return guest.stockObject(NULL_PEN);
    return guest.createPen({ style: style >= 0 && style <= PS_INSIDEFRAME ? style : 0, width: Math.abs(width), color });
}

function createHatchBrush(guest: GdiGuest, hatch: number, color: number): number {
    if (hatch < 0 || hatch >= HS_API_MAX) return 0;
    return guest.createBrush(hatch < HATCHES ? { color, hatch } : { color });
}

function createPatternBrush(guest: GdiGuest, bitmap: number): number {
    const pattern = guest.pattern(bitmap);
    return pattern ? guest.createBrush(pattern, bitmap) : fail(guest, ERROR_INVALID_HANDLE);
}

type Attribute = "rop2" | "fillMode" | "arcDirection" | "brushColor" | "penColor";
/** Reads one of the attributes. */
const get = (name: Attribute, error: (guest: GdiGuest) => number): SharedExport<GdiGuest> => ["h:u", (guest, hdc) => guest.device(hdc!)?.attributes[name] ?? error(guest)];
/** Changes one of the attributes and returns what it was. */
const set = (name: Attribute, error: (guest: GdiGuest) => number): SharedExport<GdiGuest> => ["hu:u", (guest, hdc, value) => {
    const attributes = guest.device(hdc!)?.attributes;
    if (!attributes) return error(guest);
    const before = attributes[name];
    attributes[name] = value!;
    return before;
}];
const none = () => 0, invalid = (guest: GdiGuest) => fail(guest, ERROR_INVALID_PARAMETER), noColor = (guest: GdiGuest) => fail(guest, ERROR_INVALID_PARAMETER, CLR_INVALID);

export const OBJECT_EXPORTS: SharedExports<GdiGuest> = {
    GetStockObject: ["i:h", (guest, index) => (index! >= 0 && index! <= DC_PEN && index !== NO_OBJECT ? guest.stockObject(index!) : 0)],
    CreatePen: ["iiu:h", createPen],
    CreatePenIndirect: ["p:h", (guest, pen) => {
        const { memory } = guest;
        return memory.readable(pen!, 16) ? createPen(guest, memory.i32(pen!), memory.i32(pen! + 4), memory.u32(pen! + 12)) : 0;
    }],
    ExtCreatePen: ["uupup:h", (guest, kind, width, brush, count, lengths) => {
        const { memory } = guest, style = kind! & PS_STYLE_MASK, geometric = (kind! & PS_TYPE_MASK) === PS_GEOMETRIC;
        if (!memory.readable(brush!, 12)) return 0;
        const paint = memory.u32(brush!), color = memory.u32(brush! + 4);
        if (style === PS_NULL || paint === BS_NULL) return guest.stockObject(NULL_PEN);
        if (geometric ? style === PS_ALTERNATE : width !== 1 || style === PS_INSIDEFRAME || paint !== BS_SOLID) return fail(guest, ERROR_INVALID_PARAMETER);
        let dashes = DASHES[style];
        if (geometric) dashes = dashes?.map((length, i) => (i & 1 || length === STYLE_UNIT ? 1 : 3));
        else if (style === PS_ALTERNATE) dashes = [1, 1];
        if (style === PS_USERSTYLE) {
            if (!count || count > MOST_DASHES || !memory.readable(lengths!, 4 * count)) return fail(guest, ERROR_INVALID_PARAMETER);
            // With an odd number of lengths the second round draws what the first one left out.
            dashes = Array.from({ length: count & 1 ? 2 * count : count }, (_, i) => memory.u32(lengths! + 4 * (i % count)) * (geometric ? 1 : STYLE_UNIT));
        }
        // A cosmetic pen draws one pixel at any scale, as one of width 0 does.
        return guest.createPen({ style: style > PS_INSIDEFRAME ? 0 : style, width: geometric ? Math.abs(width! | 0) : 0, color, dashes: dashes ?? [] });
    }],
    CreateSolidBrush: ["u:h", (guest, color) => guest.createBrush({ color: color! })],
    CreateHatchBrush: ["iu:h", createHatchBrush],
    CreatePatternBrush: ["h:h", createPatternBrush],
    CreateBrushIndirect: ["p:h", (guest, brush) => {
        const { memory } = guest;
        if (!memory.readable(brush!, 8 + memory.pointerSize)) return 0;
        switch (memory.u32(brush!)) {
            case BS_SOLID: return guest.createBrush({ color: memory.u32(brush! + 4) });
            case BS_NULL: return guest.stockObject(NULL_BRUSH);
            case BS_HATCHED: return createHatchBrush(guest, memory.i32(brush! + 8), memory.u32(brush! + 4));
            case BS_PATTERN: return createPatternBrush(guest, memory.u32(brush! + 8));
            default: return 0;
        }
    }],
    // Windows has not kept anything back since it realizes brushes when it draws.
    UnrealizeObject: ["h:u", (guest, object) => +guest.isObject(object!)],
    SetROP2: set("rop2", invalid), GetROP2: get("rop2", none),
    SetPolyFillMode: set("fillMode", invalid), GetPolyFillMode: get("fillMode", none),
    SetArcDirection: ["hu:u", (guest, hdc, direction) => {
        const attributes = guest.device(hdc!)?.attributes;
        if (!attributes) return 0;
        if (direction !== 1 && direction !== 2) return fail(guest, ERROR_INVALID_PARAMETER);
        const before = attributes.arcDirection;
        attributes.arcDirection = direction;
        return before;
    }],
    GetArcDirection: get("arcDirection", none),
    SetDCBrushColor: set("brushColor", noColor), GetDCBrushColor: get("brushColor", noColor),
    SetDCPenColor: set("penColor", noColor), GetDCPenColor: get("penColor", noColor),
    SetBrushOrgEx: ["hiip:u", (guest, hdc, x, y, before) => {
        const attributes = guest.device(hdc!)?.attributes, { memory } = guest;
        if (!attributes) return fail(guest, ERROR_INVALID_HANDLE);
        if (before && memory.usable(before, 8)) {
            memory.setU32(before, attributes.brushX >>> 0);
            memory.setU32(before + 4, attributes.brushY >>> 0);
        }
        attributes.brushX = x!;
        attributes.brushY = y!;
        return 1;
    }],
    GetBrushOrgEx: ["hp:u", (guest, hdc, point) => {
        const attributes = guest.device(hdc!)?.attributes, { memory } = guest;
        if (!attributes || !point) return fail(guest, ERROR_INVALID_PARAMETER);
        if (!memory.usable(point, 8)) return 0;
        memory.setU32(point, attributes.brushX >>> 0);
        memory.setU32(point + 4, attributes.brushY >>> 0);
        return 1;
    }],
};
