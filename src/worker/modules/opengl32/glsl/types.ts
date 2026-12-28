/** GLSL types. Scalars, vectors, matrices and samplers are interned: compare them by identity. */

export type ScalarName = "float" | "int" | "uint" | "bool";
export type SamplerDim = "1d" | "2d" | "3d" | "cube" | "rect" | "1d-array" | "2d-array";

export interface VoidType { readonly kind: "void" }
export interface ScalarType { readonly kind: "scalar"; readonly scalar: ScalarName }
export interface VectorType { readonly kind: "vector"; readonly scalar: ScalarName; readonly size: number }
/** `cols` columns of `rows` components, as in both `matCxR` spellings. */
export interface MatrixType { readonly kind: "matrix"; readonly cols: number; readonly rows: number }
export interface SamplerType {
    readonly kind: "sampler";
    readonly name: string;
    readonly dim: SamplerDim;
    readonly scalar: "float" | "int" | "uint";
    readonly shadow: boolean;
}
/** `length` is null for an array whose size a redeclaration or its uses still have to give. */
export interface ArrayType { readonly kind: "array"; readonly element: GlslType; readonly length: number | null }
export interface StructField { readonly name: string; readonly type: GlslType; readonly rowMajor?: boolean }
export interface StructType { readonly kind: "struct"; readonly name: string; readonly fields: readonly StructField[] }

export type GlslType = VoidType | ScalarType | VectorType | MatrixType | SamplerType | ArrayType | StructType;
export type NumericType = ScalarType | VectorType | MatrixType;

export const VOID: VoidType = { kind: "void" };
export const FLOAT: ScalarType = { kind: "scalar", scalar: "float" };
export const INT: ScalarType = { kind: "scalar", scalar: "int" };
export const UINT: ScalarType = { kind: "scalar", scalar: "uint" };
export const BOOL: ScalarType = { kind: "scalar", scalar: "bool" };

const SCALARS: Readonly<Record<ScalarName, ScalarType>> = { float: FLOAT, int: INT, uint: UINT, bool: BOOL };

const vectorsOf = (scalar: ScalarName): readonly VectorType[] =>
    [2, 3, 4].map(size => ({ kind: "vector", scalar, size }));
const VECTORS: Readonly<Record<ScalarName, readonly VectorType[]>> = {
    float: vectorsOf("float"), int: vectorsOf("int"), uint: vectorsOf("uint"), bool: vectorsOf("bool"),
};
const MATRICES: readonly (readonly MatrixType[])[] = [2, 3, 4].map(cols =>
    [2, 3, 4].map(rows => ({ kind: "matrix" as const, cols, rows })));

export const scalarType = (scalar: ScalarName): ScalarType => SCALARS[scalar];
/** A scalar for size 1, a vector otherwise. */
export const vectorType = (scalar: ScalarName, size: number): ScalarType | VectorType =>
    size === 1 ? SCALARS[scalar] : VECTORS[scalar][size - 2]!;
export const matrixType = (cols: number, rows: number): MatrixType => MATRICES[cols - 2]![rows - 2]!;
export const VEC2 = vectorType("float", 2);
export const VEC3 = vectorType("float", 3);
export const VEC4 = vectorType("float", 4);

const SAMPLER_DIMS: readonly (readonly [string, SamplerDim, boolean])[] = [
    ["1D", "1d", true], ["2D", "2d", true], ["3D", "3d", false], ["Cube", "cube", true], ["2DRect", "rect", true],
    ["1DArray", "1d-array", true], ["2DArray", "2d-array", true],
];

function namedTypes(): ReadonlyMap<string, GlslType> {
    const types = new Map<string, GlslType>([["void", VOID]]);
    const prefix: Record<ScalarName, string> = { float: "", int: "i", uint: "u", bool: "b" };
    for (const scalar of Object.keys(SCALARS) as ScalarName[]) {
        types.set(scalar, SCALARS[scalar]);
        for (const vector of VECTORS[scalar]) types.set(`${prefix[scalar]}vec${vector.size}`, vector);
    }
    for (const column of MATRICES) for (const matrix of column) {
        types.set(`mat${matrix.cols}x${matrix.rows}`, matrix);
        if (matrix.cols === matrix.rows) types.set(`mat${matrix.cols}`, matrix);
    }
    for (const [suffix, dim, hasShadow] of SAMPLER_DIMS) {
        for (const scalar of ["float", "int", "uint"] as const) {
            const name = `${prefix[scalar]}sampler${suffix}`;
            types.set(name, { kind: "sampler", name, dim, scalar, shadow: false });
        }
        if (!hasShadow) continue;
        const name = `sampler${suffix}Shadow`;
        types.set(name, { kind: "sampler", name, dim, scalar: "float", shadow: true });
    }
    return types;
}

/** Every built-in type name of GLSL 1.10 to 1.50. */
export const TYPE_NAMES = namedTypes();

export function sameType(a: GlslType, b: GlslType): boolean {
    if (a === b) return true;
    if (a.kind === "array" && b.kind === "array") return a.length === b.length && sameType(a.element, b.element);
    if (a.kind === "struct" && b.kind === "struct") {
        return a.name === b.name && a.fields.length === b.fields.length
            && a.fields.every((field, i) => field.name === b.fields[i]!.name && sameType(field.type, b.fields[i]!.type));
    }
    return false;
}

export function typeName(type: GlslType): string {
    switch (type.kind) {
        case "void": return "void";
        case "scalar": return type.scalar;
        case "vector": return `${type.scalar === "float" ? "" : type.scalar[0]}vec${type.size}`;
        case "matrix": return type.cols === type.rows ? `mat${type.cols}` : `mat${type.cols}x${type.rows}`;
        case "sampler": return type.name;
        case "struct": return type.name || "struct";
        case "array": {
            let element: GlslType = type;
            let dims = "";
            while (element.kind === "array") {
                dims += `[${element.length ?? ""}]`;
                element = element.element;
            }
            return typeName(element) + dims;
        }
    }
}

export const isNumeric = (type: GlslType): type is NumericType =>
    type.kind === "scalar" || type.kind === "vector" || type.kind === "matrix";
export const isInteger = (type: GlslType): boolean =>
    (type.kind === "scalar" || type.kind === "vector") && (type.scalar === "int" || type.scalar === "uint");

export function scalarOf(type: GlslType): ScalarName | null {
    if (type.kind === "scalar" || type.kind === "vector") return type.scalar;
    return type.kind === "matrix" ? "float" : null;
}

/** Number of scalar components; arrays and structs count all of theirs. */
export function componentCount(type: GlslType): number {
    switch (type.kind) {
        case "scalar": return 1;
        case "vector": return type.size;
        case "matrix": return type.cols * type.rows;
        case "array": return (type.length ?? 0) * componentCount(type.element);
        case "struct": return type.fields.reduce((sum, field) => sum + componentCount(field.type), 0);
        default: return 0;
    }
}

export function containsSampler(type: GlslType): boolean {
    if (type.kind === "array") return containsSampler(type.element);
    if (type.kind === "struct") return type.fields.some(field => containsSampler(field.type));
    return type.kind === "sampler";
}

/** A sampler or an array of them: nothing but a name for a texture unit. */
export const isPureSampler = (type: GlslType): boolean =>
    type.kind === "sampler" || type.kind === "array" && isPureSampler(type.element);

/** The type of `base[i]`, or null when `base` cannot be indexed. */
export function elementType(type: GlslType): GlslType | null {
    switch (type.kind) {
        case "array": return type.element;
        case "vector": return scalarType(type.scalar);
        case "matrix": return vectorType("float", type.rows);
        default: return null;
    }
}

/** Number of elements `base[i]` can address, or null when it is not known yet. */
export function elementCount(type: GlslType): number | null {
    switch (type.kind) {
        case "array": return type.length;
        case "vector": return type.size;
        case "matrix": return type.cols;
        default: return 0;
    }
}
