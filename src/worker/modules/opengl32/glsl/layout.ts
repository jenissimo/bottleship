/** std140: where uniforms lie in a buffer, and how WGSL spells and reads that storage. */

import {
    componentCount, elementType, isPureSampler, typeName, type GlslType, type MatrixType, type StructType,
} from "./types";

const roundUp = (value: number, step: number): number => Math.ceil(value / step) * step;

export interface Extent { readonly align: number; readonly size: number }

/** Vectors a matrix is stored as, and the components of each. */
const matrixVectors = (type: MatrixType, rowMajor: boolean): readonly [number, number] =>
    rowMajor ? [type.rows, type.cols] : [type.cols, type.rows];

export function std140(type: GlslType, rowMajor = false): Extent {
    switch (type.kind) {
        case "scalar": return { align: 4, size: 4 };
        case "vector": return { align: type.size === 2 ? 8 : 16, size: type.size * 4 };
        case "matrix": return { align: 16, size: matrixVectors(type, rowMajor)[0] * 16 };
        case "array": return { align: 16, size: arrayStride(type.element, rowMajor) * (type.length ?? 0) };
        case "struct": return { align: 16, size: structLayout(type).size };
        default: return { align: 1, size: 0 };
    }
}

const arrayStride = (element: GlslType, rowMajor: boolean): number => roundUp(std140(element, rowMajor).size, 16);

/** Offsets of the members; samplers take no room. */
export function structLayout(type: StructType): { offsets: number[]; size: number } {
    let at = 0;
    const offsets = type.fields.map(field => {
        const { align, size } = std140(field.type, field.rowMajor);
        const offset = roundUp(at, align);
        at = offset + size;
        return offset;
    });
    return { offsets, size: roundUp(at, 16) };
}

/** One entry of `glGetActiveUniform`. */
export interface UniformEntry {
    readonly name: string;
    /** Element type of an array. */
    readonly type: GlslType;
    readonly arraySize: number;
    readonly offset: number;
    readonly arrayStride: number;
    readonly matrixStride: number;
    readonly rowMajor: boolean;
}

/** Splits a uniform into the entries a program reports: basic types and arrays of them. */
export function uniformEntries(name: string, type: GlslType, offset: number, rowMajor = false): UniformEntry[] {
    if (type.kind === "struct") {
        const { offsets } = structLayout(type);
        return type.fields.flatMap((field, i) =>
            uniformEntries(`${name}.${field.name}`, field.type, offset + offsets[i], field.rowMajor));
    }
    if (type.kind === "array") {
        const stride = arrayStride(type.element, rowMajor);
        if (type.element.kind !== "struct" && type.element.kind !== "array") {
            return uniformEntries(`${name}[0]`, type.element, offset, rowMajor)
                .map(entry => ({ ...entry, arraySize: type.length ?? 0, arrayStride: stride }));
        }
        return Array.from({ length: type.length ?? 0 }, (_, i) =>
            uniformEntries(`${name}[${i}]`, type.element, offset + i * stride, rowMajor)).flat();
    }
    if (type.kind === "sampler" || type.kind === "void") return [];
    return [{ name, type, arraySize: 1, offset, arrayStride: 0, matrixStride: type.kind === "matrix" ? 16 : 0, rowMajor }];
}

/** Dword offset of each component of one element, in the order `glUniform*` passes them. */
export function componentOffsets({ type, rowMajor }: UniformEntry): number[] {
    if (type.kind !== "matrix") return Array.from({ length: componentCount(type) }, (_, i) => i);
    const offsets: number[] = [];
    for (let column = 0; column < type.cols; column++) for (let row = 0; row < type.rows; row++) {
        offsets.push(rowMajor ? row * 4 + column : column * 4 + row);
    }
    return offsets;
}

const SCALAR_NAMES = { float: "f32", int: "i32", uint: "u32", bool: "bool" } as const;
const VECTOR_SUFFIX = { float: "f", int: "i", uint: "u", bool: "<bool>" } as const;

/** Declares WGSL structs on demand, separately for values and for uniform storage. */
export class WgslTypes {
    private readonly names = new Map<string, string>();
    private readonly taken = new Set<string>();
    readonly declarations: string[] = [];

    /** Type of a variable or an expression. */
    value(type: GlslType): string {
        switch (type.kind) {
            case "scalar": return SCALAR_NAMES[type.scalar];
            case "vector": return `vec${type.size}${VECTOR_SUFFIX[type.scalar]}`;
            case "matrix": return `mat${type.cols}x${type.rows}f`;
            case "array": return `array<${this.value(type.element)}, ${type.length}>`;
            case "struct": return this.struct(type, false);
            default: throw new Error(`no WGSL type for ${typeName(type)}`);
        }
    }

    /** Type of the same data in a uniform buffer. `element`: inside an array, where the stride is at least 16. */
    storage(type: GlslType, rowMajor: boolean, element = false): string {
        switch (type.kind) {
            case "scalar": {
                const scalar = type.scalar === "bool" ? "uint" : type.scalar;
                return element ? `vec4${VECTOR_SUFFIX[scalar]}` : SCALAR_NAMES[scalar];
            }
            case "vector": {
                const suffix = VECTOR_SUFFIX[type.scalar === "bool" ? "uint" : type.scalar];
                return `vec${element && type.size === 2 ? 4 : type.size}${suffix}`;
            }
            case "matrix": {
                const [vectors, size] = matrixVectors(type, rowMajor);
                // WGSL packs two-component columns to 8 bytes.
                return size === 2 ? `array<vec4f, ${vectors}>` : `mat${vectors}x${size}f`;
            }
            case "array": return `array<${this.storage(type.element, rowMajor, true)}, ${type.length}>`;
            case "struct": return this.struct(type, true);
            default: throw new Error(`no uniform storage for ${typeName(type)}`);
        }
    }

    /** True when the storage of the type is its value type, so it can be copied whole. */
    isPlain(type: GlslType, rowMajor: boolean): boolean {
        return this.storage(type, rowMajor) === this.value(type);
    }

    private struct(type: StructType, storage: boolean): string {
        const fields = type.fields.filter(field => !isPureSampler(field.type));
        const spell = (field: StructType["fields"][number]): string =>
            storage ? this.storage(field.type, !!field.rowMajor) : this.value(field.type);
        const body = fields.map((field, i) => `${storage && i === 0 ? "@align(16) " : ""}m_${field.name}: ${spell(field)}`).join(", ");
        const key = `${storage ? "S" : "V"}${type.name}{${body}}`;
        let name = this.names.get(key);
        if (!name) {
            const base = `${storage ? "SU" : "S"}_${type.name}`;
            name = base;
            for (let i = 1; this.taken.has(name); i++) name = `${base}_${i}`;
            this.taken.add(name);
            this.names.set(key, name);
            this.declarations.push(`struct ${name} { ${body} }`);
        }
        return name;
    }

    /** A uniform block; its members need explicit alignment where std140 is coarser than WGSL. */
    block(name: string, type: StructType): void {
        const fields = type.fields.filter(field => !isPureSampler(field.type)).map(field => {
            const align = std140(field.type, field.rowMajor).align === 16 ? "@align(16) " : "";
            return `${align}m_${field.name}: ${this.storage(field.type, !!field.rowMajor)}`;
        });
        this.declarations.push(`struct ${name} { ${fields.join(", ")} }`);
    }
}

/** A place in a uniform buffer. */
export interface UniformPlace {
    /** Of the storage, or of the value itself once `loaded` is set. */
    readonly path: string;
    readonly type: GlslType;
    readonly rowMajor: boolean;
    readonly element: boolean;
    /** A part that is not one piece of storage: a column of a row-major matrix. */
    readonly loaded?: boolean;
}

export function placeField({ path, type }: UniformPlace, field: number): UniformPlace {
    const { name, type: fieldType, rowMajor } = (type as StructType).fields[field];
    return { path: `${path}.m_${name}`, type: fieldType, rowMajor: !!rowMajor, element: false };
}

/** `index` is repeated for a row-major matrix, so it must be free of effects. */
export function placeIndex({ path, type, rowMajor, loaded }: UniformPlace, index: string): UniformPlace {
    const element = elementType(type)!;
    if (type.kind === "matrix" && rowMajor) {
        const rows = Array.from({ length: type.rows }, (_, i) => `${path}[${i}][${index}]`);
        return { path: `vec${type.rows}f(${rows.join(", ")})`, type: element, rowMajor, element: false, loaded: true };
    }
    return { path: `${path}[${index}]`, type: element, rowMajor, element: type.kind !== "vector", loaded };
}

/** The value at a place, for everything but arrays and structs. */
export function loadPlace({ path, type, rowMajor, element, loaded }: UniformPlace, types: WgslTypes): string {
    if (loaded) return path;
    if (type.kind === "scalar") {
        const scalar = element ? `${path}.x` : path;
        return type.scalar === "bool" ? `(${scalar} != 0u)` : scalar;
    }
    if (type.kind === "vector") {
        const vector = element && type.size === 2 ? `${path}.xy` : path;
        return type.scalar === "bool" ? `(${vector} != vec${type.size}u())` : vector;
    }
    if (type.kind !== "matrix") throw new Error(`cannot load ${typeName(type)} in one piece`);
    const [vectors, size] = matrixVectors(type, rowMajor);
    if (!rowMajor) {
        if (size > 2) return path;
        return `${types.value(type)}(${Array.from({ length: vectors }, (_, i) => `${path}[${i}].xy`).join(", ")})`;
    }
    if (size > 2) return `transpose(${path})`;
    const columns = ["x", "y"].map(component =>
        `vec${vectors}f(${Array.from({ length: vectors }, (_, i) => `${path}[${i}].${component}`).join(", ")})`);
    return `${types.value(type)}(${columns.join(", ")})`;
}
