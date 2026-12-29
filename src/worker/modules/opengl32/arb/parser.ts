/** ARB_vertex_program and ARB_fragment_program text to the shader tree that the GLSL translator links and emits. */

import type { Expr, ShaderStage, ShaderUnit, Statement, TextureOperation, Variable } from "../glsl/ast";
import { builtinType, builtinVariable, DEFAULT_LIMITS } from "../glsl/builtins";
import { BOOL, componentCount, FLOAT, INT, TYPE_NAMES, VEC3, VEC4, vectorType, VOID, type GlslType, type SamplerType } from "../glsl/types";
import { instructionOf, resultOf, type Source } from "./instructions";
import { AssemblyError, Tokens, type Token } from "./lexer";
import {
    boundSources, constantSource, parameterRuns, sourceKey, stateSource, type ParameterRun, type ParameterSource, type ProgramLimits,
} from "./parameters";
import { binary, call, constant, createVariable, element, integer, negate, read, same, swizzle, vector } from "./tree";

export interface ProgramResources {
    instructions: number;
    aluInstructions: number;
    textureInstructions: number;
    textureIndirections: number;
    temporaries: number;
    parameters: number;
    attributes: number;
    addressRegisters: number;
}

export interface AssembledProgram {
    readonly unit: ShaderUnit;
    /** What fills the vectors of the uniform array called `parameterArray`. */
    readonly parameters: readonly ParameterRun[];
    readonly parameterArray: string;
    /** A bit for each set of texture coordinates that a fragment program reads or a vertex program writes. */
    readonly coordinates: number;
    /** The sampler uniforms, each with the texture unit the text names. */
    readonly textures: readonly { readonly name: string; readonly unit: number; readonly type: SamplerType }[];
    readonly resources: Readonly<ProgramResources>;
}

const HEADER: Readonly<Record<ShaderStage, string>> = { vertex: "!!ARBvp1.0", fragment: "!!ARBfp1.0" };
const STATEMENTS = ["ALIAS", "ATTRIB", "END", "OPTION", "OUTPUT", "PARAM", "SWZ", "TEMP", "program", "result", "state"];
const STAGE_WORDS: Readonly<Record<ShaderStage, readonly string[]>> = {
    vertex: ["ADDRESS", "ARL", "vertex"], fragment: ["KIL", "TEX", "TXB", "TXP", "fragment", "texture"],
};

const POSITION_INVARIANT = "ARB_position_invariant";
const SHADOW = "ARB_fragment_program_shadow";
const DRAW_BUFFERS = "ARB_draw_buffers";
const FOG = ["ARB_fog_linear", "ARB_fog_exp", "ARB_fog_exp2"];
/** The members of a group exclude each other. */
const OPTIONS: Readonly<Record<ShaderStage, readonly (readonly string[])[]>> = {
    vertex: [[POSITION_INVARIANT]], fragment: [[SHADOW], [DRAW_BUFFERS], FOG, ["ARB_precision_hint_fastest", "ARB_precision_hint_nicest"]],
};
/** Instructions of the limit that an option takes for itself. */
const OPTION_COST: Readonly<Record<string, number>> = { [POSITION_INVARIANT]: 4, ARB_fog_linear: 2, ARB_fog_exp: 3, ARB_fog_exp2: 4 };

const sampler = (name: string): SamplerType => TYPE_NAMES.get(name) as SamplerType;
/** Components a target reads of the coordinate, and its sampler. */
const TARGETS: Readonly<Record<string, readonly [number, SamplerType]>> = {
    "1D": [1, sampler("sampler1D")], "2D": [2, sampler("sampler2D")], "3D": [3, sampler("sampler3D")],
    CUBE: [3, sampler("samplerCube")], RECT: [2, sampler("sampler2DRect")],
    SHADOW1D: [3, sampler("sampler1DShadow")], SHADOW2D: [3, sampler("sampler2DShadow")], SHADOWRECT: [3, sampler("sampler2DRectShadow")],
};
const TEXTURE_OPERATIONS: Readonly<Record<string, TextureOperation>> = {
    TEX: { mode: "implicit", projective: false, offset: false, widened: true },
    TXP: { mode: "implicit", projective: true, offset: false, widened: true },
    TXB: { mode: "bias", projective: false, offset: false, widened: true },
};

const ALL = [0, 1, 2, 3];
/** Selectors of SWZ beside the four components. */
const SELECT_ZERO = 4;
const SELECT_ONE = 5;

/** `component`: the one that counts, for a result that is a single number. */
interface Result { readonly kind: "result"; readonly target: Expr; readonly component: number | null }
interface ParameterArray {
    readonly kind: "array";
    readonly sources: readonly ParameterSource[];
    /** Where the whole array stands among the uniforms, which only an address register needs; -1 before. */
    base: number;
}
type Register =
    | { readonly kind: "temporary"; readonly variable: Variable }
    | { readonly kind: "address"; readonly variable: Variable }
    | { readonly kind: "attribute"; readonly value: Expr }
    | { readonly kind: "parameter"; readonly source: ParameterSource }
    | ParameterArray | Result;

interface Destination { readonly target: Expr; readonly temporary: Variable | null; readonly mask: readonly number[] }
interface TextureUse { readonly unit: number; readonly target: string; readonly variable: Variable }

/** A register, the component each of the four reads, and their signs. */
class Operand implements Source {
    constructor(
        private readonly value: Expr, readonly temporary: Variable | null,
        private readonly selectors: readonly number[], private readonly negated: readonly boolean[],
    ) {}

    pick(components: readonly number[]): Expr {
        const selected = components.map(at => this.selectors[at]);
        const signs = components.map(at => this.negated[at]);
        const signed = (value: Expr, negative: boolean): Expr => negative ? negate(value) : value;
        if (selected.every(at => at < SELECT_ZERO) && signs.every(sign => sign === signs[0])) return signed(swizzle(this.value, selected), signs[0]);
        return vector(components.length, selected.map((at, i) =>
            signed(at === SELECT_ZERO ? constant(0) : at === SELECT_ONE ? constant(1) : swizzle(this.value, [at]), signs[i])));
    }

    /** Every component that is read, once. */
    distinct(): Expr {
        return this.pick(ALL.filter(at => this.selectors.indexOf(this.selectors[at]) === at));
    }
}

export class AssemblyParser {
    private readonly tokens: Tokens;
    private readonly names = new Map<string, Register>();
    private readonly options = new Set<string>();
    private readonly resources: ProgramResources = {
        instructions: 0, aluInstructions: 0, textureInstructions: 0, textureIndirections: 1,
        temporaries: 0, parameters: 0, attributes: 0, addressRegisters: 0,
    };
    private readonly declarations: Statement[] = [];
    private readonly body: Statement[] = [];
    private readonly globals: Variable[] = [];
    private readonly builtins = new Map<string, Variable>();
    /** Whether a program with ARB_draw_buffers names its first colour, the only one that takes fog. */
    private firstColor = false;
    private readonly declared = new Set<Variable>();
    private readonly attributes = new Map<string, Expr>();
    /** For each vertex attribute in use, whether by its number: its two names exclude each other. */
    private readonly numbered = new Map<number, boolean>();
    private readonly textures = new Map<number, TextureUse>();
    private readonly bound = new Set<string>();
    private coordinates = 0;
    private readonly sources: ParameterSource[] = [];
    private readonly places = new Map<string, number>();
    private readonly parameterArray: Variable;
    /** Temporaries since the last texture indirection: all that were written, and those arithmetic touched. */
    private readonly written = new Set<Variable>();
    private readonly calculated = new Set<Variable>();

    constructor(private readonly stage: ShaderStage, private readonly text: string, private readonly limits: ProgramLimits) {
        const header = HEADER[stage];
        if (!text.startsWith(header)) throw new AssemblyError(0, `the program does not begin with ${header}`);
        this.tokens = new Tokens(text, header.length);
        const name = stage === "vertex" ? "gl_arbVertex" : "gl_arbFragment";
        this.parameterArray = createVariable(name, { kind: "array", element: VEC4, length: null }, "uniform");
    }

    parse(): AssembledProgram {
        const { tokens, stage, resources } = this;
        while (tokens.accept("OPTION")) this.option();
        while (tokens.peek().text !== "END") {
            this.statement(tokens.word("a statement"));
            tokens.expect(";");
        }
        this.finish();
        const main = {
            name: "main", key: "main()", returnType: VOID, params: [], line: 0,
            body: { kind: "block" as const, body: [...this.declarations, ...this.body] },
        };
        return {
            unit: {
                stage, version: 0, profile: "compatibility", globals: this.globals, builtins: this.builtins, functions: [main],
                originUpperLeft: false, pixelCenterInteger: false, warnings: [],
            },
            parameters: parameterRuns(this.sources), parameterArray: this.parameterArray.name, coordinates: this.coordinates, resources,
            textures: [...this.textures.values()].map(({ unit, variable }) => ({ name: variable.name, unit, type: variable.type as SamplerType })),
        };
    }

    private option(): void {
        const { text, at } = this.tokens.word("an option");
        const group = OPTIONS[this.stage].find(names => names.includes(text));
        if (!group) throw new AssemblyError(at, `option ${text} is not supported`);
        const other = group.find(name => name !== text && this.options.has(name));
        if (other) throw new AssemblyError(at, `options ${other} and ${text} exclude each other`);
        this.options.add(text);
        this.tokens.expect(";");
    }

    // ---- declarations

    private statement(word: Token): void {
        const { tokens, resources } = this;
        switch (word.text) {
            case "TEMP": this.variables("temporary", () => `r${resources.temporaries++}`, VEC4); return;
            case "ATTRIB": this.name(() => this.attribute()); return;
            case "OUTPUT": this.name(() => this.result()); return;
            case "ALIAS": this.name(() => this.named(tokens.word("a name"))); return;
            case "PARAM": this.parameter(); return;
            case "ADDRESS":
                if (this.stage === "vertex") {
                    this.variables("address", () => `a${resources.addressRegisters++}`, INT);
                    return;
                }
        }
        this.instruction(word);
    }

    private newName(): string {
        const { text, at } = this.tokens.word("a name");
        const operation = this.stage === "fragment" ? text.replace(/_SAT$/, "") : text;
        if (STATEMENTS.includes(operation) || STAGE_WORDS[this.stage].includes(operation) || instructionOf(operation, this.stage)) {
            throw new AssemblyError(at, `"${text}" is a reserved word`);
        }
        if (this.names.has(text)) throw new AssemblyError(at, `"${text}" is declared twice`);
        return text;
    }

    private variables(kind: "temporary" | "address", spelling: () => string, type: GlslType): void {
        do this.names.set(this.newName(), { kind, variable: createVariable(spelling(), type, "local", { written: true }) });
        while (this.tokens.accept(","));
    }

    private name(what: () => Register): void {
        const name = this.newName();
        this.tokens.expect("=");
        this.names.set(name, what());
    }

    private named({ text, at }: Token): Register {
        const register = this.names.get(text);
        if (!register) throw new AssemblyError(at, `"${text}" is not declared`);
        return register;
    }

    private parameter(): void {
        const { tokens } = this;
        const name = this.newName();
        if (!tokens.accept("[")) {
            tokens.expect("=");
            this.names.set(name, { kind: "parameter", source: this.binding(false)[0] });
            return;
        }
        const { at, text } = tokens.peek();
        const size = text === "]" ? null : tokens.integer(this.limits.parameters + 1, "array size");
        for (const mark of ["]", "=", "{"]) tokens.expect(mark);
        const sources: ParameterSource[] = [];
        do sources.push(...this.binding(true));
        while (tokens.accept(","));
        tokens.expect("}");
        if (size !== null && size !== sources.length) throw new AssemblyError(at, `the array has ${sources.length} entries, not ${size}`);
        this.names.set(name, { kind: "array", sources, base: -1 });
    }

    private binding(many: boolean): ParameterSource[] {
        const { text } = this.tokens.peek();
        const sources = text === "program" || text === "state" ? boundSources(this.tokens, this.stage, this.limits, many) : [constantSource(this.tokens)];
        for (const source of sources) this.bound.add(sourceKey(source));
        return sources;
    }

    // ---- registers

    private builtin(name: string): Variable {
        let variable = this.builtins.get(name);
        if (!variable) {
            const { type, storage } = builtinVariable(name, this.stage)!;
            this.builtins.set(name, variable = createVariable(name, builtinType(type, DEFAULT_LIMITS), storage, { builtin: true }));
        }
        return variable;
    }

    private textureCoordinate(unit: number): Expr {
        const variable = this.builtin("gl_TexCoord");
        this.coordinates |= 1 << unit;
        variable.maxIndex = Math.max(variable.maxIndex, unit);
        return element(variable, integer(unit), VEC4);
    }

    private attribute(): Register {
        const { tokens, stage, limits } = this;
        const { at } = tokens.peek();
        tokens.expect(stage);
        tokens.expect(".");
        const shared = ["position", "color", "fogcoord", "texcoord"] as const;
        const item = tokens.oneOf(stage === "vertex" ? [...shared, "normal", "attrib"] as const : shared);
        const secondary = item === "color" && tokens.acceptMember(["primary", "secondary"]) === "secondary";
        const index = item === "attrib" ? tokens.index(limits.attributes, "attribute")
            : item === "texcoord" ? tokens.optionalIndex(limits.textureCoordinates, "texture unit") : 0;
        if (stage === "vertex") {
            const place = { position: 0, normal: 2, color: secondary ? 4 : 3, fogcoord: 5, texcoord: 8 + index, attrib: index }[item];
            const byNumber = item === "attrib";
            if ((this.numbered.get(place) ?? byNumber) !== byNumber) {
                throw new AssemblyError(at, `vertex.attrib[${place}] and the named attribute in its place exclude each other`);
            }
            this.numbered.set(place, byNumber);
        }
        const key = `${item} ${secondary} ${index}`;
        let value = this.attributes.get(key);
        if (!value) this.attributes.set(key, value = this.attributeValue(item, secondary, index));
        return { kind: "attribute", value };
    }

    private attributeValue(item: string, secondary: boolean, index: number): Expr {
        const isVertex = this.stage === "vertex";
        switch (item) {
            case "position": return read(this.builtin(isVertex ? "gl_Vertex" : "gl_FragCoord"));
            case "color": return read(this.builtin(secondary ? "gl_SecondaryColor" : "gl_Color"));
            case "texcoord": return isVertex ? read(this.builtin(`gl_MultiTexCoord${index}`)) : this.textureCoordinate(index);
            case "normal": return this.widened("normal", "gl_Normal", 1);
            case "fogcoord": return this.widened("fogcoord", isVertex ? "gl_FogCoord" : "gl_FogFragCoord", 0, 0, 1);
        }
        // Attribute 0 is the position under either name.
        if (index === 0) return read(this.builtin("gl_Vertex"));
        const variable = createVariable(`gl_arbAttribute${index}`, VEC4, "in", { location: index });
        this.globals.push(variable);
        return read(variable);
    }

    private widened(name: string, builtin: string, ...rest: number[]): Expr {
        const variable = createVariable(name, VEC4, "local");
        this.declarations.push({ kind: "declare", variable, init: vector(4, [read(this.builtin(builtin)), constant(...rest)]) });
        return read(variable);
    }

    private result(): Result {
        const { tokens } = this;
        tokens.expect("result");
        tokens.expect(".");
        const whole = (name: string): Result => ({ kind: "result", target: read(this.builtin(name)), component: null });
        const single = (name: string, component: number): Result => ({ ...whole(name), component });
        if (this.stage === "fragment") {
            if (tokens.oneOf(["color", "depth"]) === "depth") return single("gl_FragDepth", 2);
            if (!this.options.has(DRAW_BUFFERS)) return whole("gl_FragColor");
            const output = tokens.optionalIndex(DEFAULT_LIMITS.MaxDrawBuffers, "draw buffer"), colors = this.builtin("gl_FragData");
            colors.maxIndex = Math.max(colors.maxIndex, output);
            this.firstColor ||= output === 0;
            return { kind: "result", target: element(colors, integer(output), VEC4), component: null };
        }
        const items = ["color", "fogcoord", "pointsize", "texcoord"] as const;
        switch (tokens.oneOf(this.options.has(POSITION_INVARIANT) ? items : ["position", ...items] as const)) {
            case "position": return whole("gl_Position");
            case "fogcoord": return single("gl_FogFragCoord", 0);
            case "pointsize": return single("gl_PointSize", 0);
            case "texcoord": {
                const unit = tokens.optionalIndex(this.limits.textureCoordinates, "texture unit");
                return { kind: "result", target: this.textureCoordinate(unit), component: null };
            }
            case "color": {
                const face = tokens.acceptMember(["front", "back"]) === "back" ? "Back" : "Front";
                const secondary = tokens.acceptMember(["primary", "secondary"]) === "secondary";
                return whole(`gl_${face}${secondary ? "Secondary" : ""}Color`);
            }
        }
    }

    private use(variable: Variable): Expr {
        if (!this.declared.has(variable)) {
            this.declared.add(variable);
            this.declarations.push({ kind: "declare", variable, init: null });
        }
        return read(variable);
    }

    private parameterValue(source: ParameterSource): Expr {
        if (source.kind === "constant") return constant(...source.value);
        const key = sourceKey(source);
        let at = this.places.get(key);
        if (at === undefined) this.places.set(key, at = this.sources.push(source) - 1);
        return element(this.parameterArray, integer(at), VEC4);
    }

    private arrayValue(array: ParameterArray): Expr {
        const { tokens } = this;
        tokens.expect("[");
        if (tokens.peek().kind !== "word") {
            const source = array.sources[tokens.integer(array.sources.length, "array index")];
            tokens.expect("]");
            return this.parameterValue(source);
        }
        const address = this.addressRegister();
        const offset = tokens.accept("+") ? tokens.integer(64, "offset") : tokens.accept("-") ? -tokens.integer(65, "offset") : 0;
        tokens.expect("]");
        if (array.base < 0) array.base = this.sources.push(...array.sources) - array.sources.length;
        return element(this.parameterArray, binary("+", address, integer(array.base + offset)), VEC4);
    }

    private addressRegister(): Expr {
        const token = this.tokens.word("an address register");
        const register = this.named(token);
        if (register.kind !== "address") throw new AssemblyError(token.at, `"${token.text}" is not an address register`);
        this.tokens.expect(".");
        this.tokens.expect("x");
        return this.use(register.variable);
    }

    // ---- operands

    /** The register of a source operand, and the temporary it is, if it is one. */
    private register(): { value: Expr; temporary: Variable | null } {
        const { tokens } = this;
        const token = tokens.peek();
        const value = (from: Expr): { value: Expr; temporary: null } => ({ value: from, temporary: null });
        if (token.kind === "number" || ["{", "program", "state"].includes(token.text)) return value(this.parameterValue(this.binding(false)[0]));
        const register = token.text === this.stage ? this.attribute() : this.named(tokens.word("a source operand"));
        switch (register.kind) {
            case "temporary": return { value: this.use(register.variable), temporary: register.variable };
            case "attribute": return value(register.value);
            case "parameter": return value(this.parameterValue(register.source));
            case "array": return value(this.arrayValue(register));
            default: throw new AssemblyError(token.at, `"${token.text}" cannot be read`);
        }
    }

    /** Components by their letters; the two sets do not mix. */
    private components({ text, at }: Token, what: string, valid: (components: readonly number[]) => boolean): number[] {
        for (const letters of this.stage === "vertex" ? ["xyzw"] : ["xyzw", "rgba"]) {
            const components = [...text].map(letter => letters.indexOf(letter));
            if (!components.includes(-1) && valid(components)) return components;
        }
        throw new AssemblyError(at, `"${text}" is not ${what}`);
    }

    private isNegative(): boolean {
        const negative = this.tokens.accept("-");
        if (!negative) this.tokens.accept("+");
        return negative;
    }

    /** `v` for a vector, `s` for a scalar: a register then has to name its component. */
    private source(kind: string): Operand {
        const { tokens } = this;
        const negative = this.isNegative();
        const isNumber = tokens.peek().kind === "number";
        const { value, temporary } = this.register();
        const isScalar = kind === "s";
        let selectors = ALL;
        if (isScalar && !isNumber || tokens.peek().text === ".") {
            tokens.expect(".");
            selectors = this.components(tokens.word("a component"), isScalar ? "one component" : "a swizzle",
                ({ length }) => length === 1 || length === 4 && !isScalar);
        }
        return new Operand(value, temporary, ALL.map(at => selectors[at] ?? selectors[0]), ALL.map(() => negative));
    }

    /** The operand of SWZ: a register, then for each component a sign and 0, 1 or a component. */
    private extendedSource(): Operand {
        const { tokens } = this;
        const { value, temporary } = this.register();
        const negated: boolean[] = [];
        let letters = "";
        const selectors = ALL.map(() => {
            tokens.expect(",");
            negated.push(this.isNegative());
            if (tokens.accept("0")) return SELECT_ZERO;
            if (tokens.accept("1")) return SELECT_ONE;
            const token = tokens.word("0, 1 or a component");
            letters += token.text;
            return this.components({ ...token, text: letters }, "a swizzle", () => token.text.length === 1).pop()!;
        });
        return new Operand(value, temporary, selectors, negated);
    }

    private destination(): Destination {
        const { tokens } = this;
        const token = tokens.peek();
        const register = token.text === "result" ? this.result() : this.named(tokens.word("a destination"));
        if (register.kind !== "temporary" && register.kind !== "result") throw new AssemblyError(token.at, `"${token.text}" cannot be written`);
        const mask = !tokens.accept(".") ? ALL : this.components(tokens.word("a write mask"), "a write mask",
            components => components.every((at, i) => i === 0 || at > components[i - 1]));
        if (register.kind === "temporary") return { target: this.use(register.variable), temporary: register.variable, mask };
        const { target, component } = register;
        return { target, temporary: null, mask: component === null ? mask : mask.filter(at => at === component) };
    }

    // ---- instructions

    private instruction({ text, at }: Token): void {
        const { tokens, stage, resources } = this;
        const saturate = stage === "fragment" && text.endsWith("_SAT");
        const name = saturate ? text.slice(0, -4) : text;
        const texture = Object.hasOwn(TEXTURE_OPERATIONS, name) ? TEXTURE_OPERATIONS[name] : null;
        resources.instructions++;
        if (stage === "fragment" && (texture || text === "KIL")) {
            resources.textureInstructions++;
            if (texture) this.sample(texture, saturate);
            else this.kill();
            return;
        }
        resources.aluInstructions++;
        if (stage === "vertex" && text === "ARL") {
            this.loadAddress();
            return;
        }
        const instruction = instructionOf(name, stage);
        if (!instruction && name !== "SWZ") throw new AssemblyError(at, `unknown instruction "${text}"`);
        const destination = this.destination();
        const operands = instruction ? [...instruction.sources].map(kind => {
            tokens.expect(",");
            return this.source(kind);
        }) : [];
        if (!instruction) {
            tokens.expect(",");
            operands.push(this.extendedSource());
        }
        for (const { temporary } of [...operands, destination]) if (temporary) this.calculated.add(temporary);
        this.write(destination, saturate, mask => instruction ? resultOf(instruction, mask, operands) : { mask, value: operands[0].pick(mask) });
    }

    private write(
        { target, temporary, mask: wanted }: Destination, saturate: boolean,
        result: (mask: readonly number[]) => { readonly mask: readonly number[]; readonly value: Expr },
    ): void {
        if (temporary) this.written.add(temporary);
        if (!wanted.length) return;
        const { mask, value } = result(wanted);
        if (!mask.length) return;
        this.store(target.type === FLOAT ? target : swizzle(target, mask), saturate ? this.saturated(value) : value);
    }

    private saturated(value: Expr): Expr {
        return call("clamp", value.type, value, same(value, 0), same(value, 1));
    }

    private store(target: Expr, value: Expr): void {
        this.body.push({ kind: "expression", expr: { op: "assign", target, operator: null, value, type: target.type, line: 0 } });
    }

    private loadAddress(): void {
        const register = this.addressRegister();
        this.tokens.expect(",");
        this.store(register, { op: "convert", type: INT, operand: call("floor", FLOAT, this.source("s").pick([0])), line: 0 });
    }

    /** A texture instruction that depends on a result since the last indirection begins the next one. */
    private countIndirection(coordinate: Operand, destination: Destination | null): void {
        const isRead = coordinate.temporary && this.written.has(coordinate.temporary);
        if (!isRead && !(destination?.temporary && this.calculated.has(destination.temporary))) return;
        this.resources.textureIndirections++;
        this.written.clear();
        this.calculated.clear();
    }

    private kill(): void {
        const operand = this.source("v");
        this.countIndirection(operand, null);
        const value = operand.distinct();
        const isNegative = call("lessThan", vectorType("bool", componentCount(value.type)), value, same(value, 0));
        const condition = value.type === FLOAT ? isNegative : call("any", BOOL, isNegative);
        this.body.push({ kind: "if", condition, then: { kind: "discard" }, otherwise: null });
    }

    private sample(operation: TextureOperation, saturate: boolean): void {
        const { tokens } = this;
        const destination = this.destination();
        tokens.expect(",");
        const coordinate = this.source("v");
        tokens.expect(",");
        tokens.expect("texture");
        const unit = tokens.optionalIndex(this.limits.imageUnits, "texture unit");
        tokens.expect(",");
        const { text, at } = tokens.word("a texture target");
        if (!Object.hasOwn(TARGETS, text) || TARGETS[text][1].shadow && !this.options.has(SHADOW)) {
            throw new AssemblyError(at, `"${text}" is not a texture target`);
        }
        const [size, type] = TARGETS[text];
        let texture = this.textures.get(unit);
        if (texture && texture.target !== text) throw new AssemblyError(at, `texture[${unit}] is read as ${texture.target} and as ${text}`);
        if (!texture) {
            this.textures.set(unit, texture = { unit, target: text, variable: createVariable(`gl_arbTexture${unit}`, type, "uniform") });
            this.globals.push(texture.variable);
        }
        this.countIndirection(coordinate, destination);
        const args = [read(texture.variable), coordinate.pick(operation.projective ? ALL : ALL.slice(0, size))];
        if (operation.mode === "bias") args.push(coordinate.pick([3]));
        const value: Expr = { op: "builtin", name: "texture", args, texture: operation, type: VEC4, line: 0 };
        this.write(destination, saturate, mask => ({ mask, value: swizzle(value, mask) }));
    }

    // ---- the end of the program

    private finish(): void {
        const { resources, limits } = this;
        if (this.options.has(POSITION_INVARIANT)) {
            const matrix = read(this.builtin("gl_ModelViewProjectionMatrix"));
            this.store(read(this.builtin("gl_Position")), binary("*", matrix, read(this.builtin("gl_Vertex")), VEC4));
        }
        const fog = FOG.find(name => this.options.has(name));
        if (fog && this.builtins.has("gl_FragColor")) this.applyFog(fog, read(this.builtin("gl_FragColor")));
        if (fog && this.firstColor) this.applyFog(fog, element(this.builtin("gl_FragData"), integer(0), VEC4));
        const coordinates = this.builtins.get("gl_TexCoord");
        if (coordinates) coordinates.type = { kind: "array", element: VEC4, length: coordinates.maxIndex + 1 };
        if (this.sources.length) {
            this.parameterArray.type = { kind: "array", element: VEC4, length: this.sources.length };
            this.globals.push(this.parameterArray);
        }
        resources.parameters = this.bound.size;
        resources.attributes = this.attributes.size;
        const cost = [...this.options].reduce((sum, name) => sum + (OPTION_COST[name] ?? 0), 0);
        for (const [what, count, limit] of [
            ["instructions", resources.instructions + cost, limits.instructions], ["temporaries", resources.temporaries, limits.temporaries],
            ["parameters", resources.parameters, limits.parameters], ["attributes", resources.attributes, limits.attributes],
            ["address registers", resources.addressRegisters, limits.addressRegisters],
            ["texture indirections", resources.textureIndirections, limits.textureIndirections],
        ] as const) {
            if (count > limit) throw new AssemblyError(this.text.length, `the program needs ${count} ${what}, the limit is ${limit}`);
        }
    }

    /** Blends the clamped colour with the fog colour, as the fixed-function pipeline does after texturing. */
    private applyFog(option: string, color: Expr): void {
        const rgb = [0, 1, 2];
        const coordinate = read(this.builtin("gl_FogFragCoord"));
        const params = this.parameterValue(stateSource("fog.params"));
        const depth = binary("*", swizzle(params, [0]), coordinate);
        const factor = option === "ARB_fog_linear" ? binary("*", binary("-", swizzle(params, [2]), coordinate), swizzle(params, [3]))
            : call("exp", FLOAT, negate(option === "ARB_fog_exp" ? depth : binary("*", depth, depth)));
        this.store(color, this.saturated(color));
        const fogColor = this.parameterValue(stateSource("fog.color"));
        this.store(swizzle(color, rgb), call("mix", VEC3, swizzle(fogColor, rgb), swizzle(color, rgb), this.saturated(factor)));
    }
}
