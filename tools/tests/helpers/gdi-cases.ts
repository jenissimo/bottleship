/**
 * Drawings as one line each: the size of a white 32-bit DIB section in a memory DC, and what is done with it,
 * divided by "|". A native program has made the same ones with the GDI of Windows (fixtures/gdi-shapes.txt).
 */
import type { GuestRig } from "./both-abis";

export interface Drawing {
    /** What the functions returned that tell something. */
    readonly results: number[];
    /** The current position at the end. */
    readonly at: readonly [x: number, y: number];
    /** 0xRRGGBB. */
    readonly pixels: Uint32Array;
}

type Rig = Pick<GuestRig, "call" | "data" | "memory" | "lastError">;

/** Functions that get the numbers as they are after the device context, and those whose result does not matter. */
const PLAIN = new Set(["Rectangle", "RoundRect", "Ellipse", "Arc", "ArcTo", "Chord", "Pie", "LineTo"]);
const QUIET: Record<string, string> = {
    bkmode: "SetBkMode", clip: "IntersectClipRect", exclude: "ExcludeClipRect", mapmode: "SetMapMode", graphics: "SetGraphicsMode",
    at: "MoveToEx", org: "SetBrushOrgEx", wext: "SetWindowExtEx", vext: "SetViewportExtEx", worg: "SetWindowOrgEx", vorg: "SetViewportOrgEx",
};
const POINTS = new Set(["Polygon", "Polyline", "PolylineTo", "PolyBezier", "PolyBezierTo"]);
const ATTRIBUTES: Record<string, string> = { rop: "SetROP2", mode: "SetPolyFillMode", arc: "SetArcDirection" };
const OBJ_BRUSH = 2, NULL_BRUSH = 5, NULL_PEN = 8, DC_BRUSH = 18, DC_PEN = 19;

const words = (...values: number[]) => new Uint8Array(new Int32Array(values).buffer);
const bits = (value: number) => new Int32Array(new Float32Array([value]).buffer)[0]!;
/** A COLORREF from RRGGBB. */
const color = (text: string) => { const v = parseInt(text, 16); return v >> 16 & 0xff | v & 0xff00 | (v & 0xff) << 16; };

/** A 32-bit top-down DIB section. */
function section({ call, data, memory }: Rig, width: number, height: number): { bitmap: number; bits: number } {
    const out = data(8), bitmap = call("CreateDIBSection", 0, data(words(40, width, -height, 1 | 32 << 16, 0, 0, 0, 0, 0, 0, 0)), 0, out, 0, 0);
    return { bitmap, bits: memory.pointer(out) };
}

export function draw(rig: Rig, line: string, look?: (dc: number) => void): Drawing {
    const { memory } = rig, call = rig.call.bind(rig), data = rig.data.bind(rig), guest: Rig = { call, data, memory, lastError: rig.lastError };
    const [[width, height], ...steps] = line.split("|").map(step => step.trim().split(/\s+/)) as [[string, string], ...string[][]];
    const size = +width * +height, dc = call("CreateCompatibleDC", 0), picture = section(guest, +width, +height), made = [picture.bitmap], results: number[] = [];
    const before = call("SelectObject", dc, picture.bitmap);
    for (let i = 0; i < size; ++i) memory.data().setUint32(picture.bits + 4 * i, 0xffffff, true);
    const select = (object: number, own = true) => { call("SelectObject", dc, object); if (own) made.push(object); };
    const brush = () => call("GetCurrentObject", dc, OBJ_BRUSH);
    const points = (list: string[]) => data(words(...list.flatMap(point => point.split(",").map(Number))));
    for (const [name, ...args] of steps as [string, ...string[]][]) {
        if (name !== "error") call("SetLastError", 0);
        const numbers = args.map(Number), keep = (value: number) => { results.push(value | 0); };
        if (PLAIN.has(name)) keep(call(name, dc, ...numbers));
        else if (QUIET[name]) call(QUIET[name], dc, ...numbers, ...(/^(at|org|.ext|.org)$/.test(name) ? [0] : []));
        else if (POINTS.has(name)) keep(call(name, dc, points(args), args.length));
        else if (ATTRIBUTES[name]) keep(call(ATTRIBUTES[name], dc, ...numbers));
        else switch (name) {
            case "PolyPolygon": case "PolyPolyline": {
                const counts = args[0]!.split(",").map(Number);
                keep(call(name, dc, points(args.slice(1)), data(words(...counts)), counts.length));
                break;
            }
            case "AngleArc": keep(call(name, dc, ...numbers.slice(0, 3), bits(numbers[3]!), bits(numbers[4]!))); break;
            case "PatBlt": keep(call(name, dc, ...numbers.slice(0, 4), parseInt(args[4]!, 16))); break;
            case "InvertRect": case "DrawFocusRect": keep(call(name, dc, data(words(...numbers)))); break;
            case "FillRect": case "FrameRect": keep(call(name, dc, data(words(...numbers)), brush())); break;
            case "fill": {
                const plain = call("CreateSolidBrush", color(args[4]!));
                keep(call("FillRect", dc, data(words(...numbers.slice(0, 4))), plain));
                call("DeleteObject", plain);
                break;
            }
            case "pen": select(call("CreatePen", numbers[0]!, numbers[1]!, color(args[2]!))); break;
            case "extpen": select(call("ExtCreatePen", numbers[0]!, numbers[1]!, data(words(0, color(args[2]!), 0, 0)), 0, 0)); break;
            case "nopen": select(call("GetStockObject", NULL_PEN), false); break;
            case "nobrush": select(call("GetStockObject", NULL_BRUSH), false); break;
            case "brush": select(call("CreateSolidBrush", color(args[0]!))); break;
            case "hatch": select(call("CreateHatchBrush", numbers[0]!, color(args[1]!))); break;
            case "pattern": {
                const rows = args[0]!.match(/../g)!.flatMap(row => [parseInt(row, 16), 0]), mono = call("CreateBitmap", 8, 8, 1, 1, data(rows));
                select(call("CreatePatternBrush", mono));
                call("DeleteObject", mono);
                break;
            }
            case "picture": {
                const tile = section(guest, numbers[0]!, numbers[1]!);
                args.slice(2).forEach((value, i) => memory.data().setUint32(tile.bits + 4 * i, parseInt(value, 16), true));
                select(call("CreatePatternBrush", tile.bitmap));
                call("DeleteObject", tile.bitmap);
                break;
            }
            case "dcbrush": case "dcpen":
                select(call("GetStockObject", name === "dcpen" ? DC_PEN : DC_BRUSH), false);
                if (args[0]) keep(call(name === "dcpen" ? "SetDCPenColor" : "SetDCBrushColor", dc, color(args[0])));
                break;
            case "bk": call("SetBkColor", dc, color(args[0]!)); break;
            case "text": call("SetTextColor", dc, color(args[0]!)); break;
            case "error": keep(rig.lastError()); break;
            default: throw new Error(`${name}: ${line}`);
        }
    }
    look?.(dc);
    const place = data(8);
    call("GetCurrentPositionEx", dc, place);
    const view = memory.data(), pixels = Uint32Array.from({ length: size }, (_, i) => view.getUint32(picture.bits + 4 * i, true) & 0xffffff);
    call("SelectObject", dc, before);
    call("DeleteDC", dc);
    for (const object of made) call("DeleteObject", object);
    return { results, at: [memory.i32(place), memory.i32(place + 4)], pixels };
}
