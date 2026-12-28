/** GLSL parser and type checker in one pass: the language declares every name before its use. */

import type {
    BinaryOperator, ConstantExpr, ConstantValue, Expr, FunctionSymbol, InterfaceBlock, Interpolation, ShaderStage,
    ShaderUnit, Statement, SwitchCase, Variable, VariableStorage,
} from "./ast";
import {
    builtinConstant, builtinOverloads, builtinType, builtinVariable, commonScalar, conversionCost, DEFAULT_LIMITS,
    isBuiltinStruct, type GlslLimits, type Overload,
} from "./builtins";
import { foldBinary, foldBuiltin, foldConstruct, foldConvert, foldField, foldIndex, foldUnary } from "./fold";
import { GlslError, parseInteger, type Diagnostic, type PreprocessResult, type Token } from "./preprocessor";
import {
    BOOL, componentCount, containsSampler, elementCount, elementType, FLOAT, INT, isInteger, isNumeric, matrixType,
    sameType, scalarOf, TYPE_NAMES, typeName, UINT, vectorType, VOID, type GlslType, type ScalarName, type StructField,
    type StructType,
} from "./types";

type GlslSymbol =
    | { readonly kind: "variable"; readonly variable: Variable }
    /** A member of a block without an instance name. */
    | { readonly kind: "member"; readonly block: Variable; readonly field: number }
    | { readonly kind: "type"; readonly type: GlslType }
    | { readonly kind: "functions"; readonly overloads: FunctionSymbol[] };

interface Qualifiers {
    readonly line: number;
    any: boolean;
    constant: boolean;
    storage: "in" | "out" | "inout" | "uniform" | "attribute" | "varying" | null;
    interpolation: Interpolation | null;
    centroid: boolean;
    invariant: boolean;
    layout: Map<string, number | null> | null;
}

const BINARY_LEVELS: readonly (readonly string[])[] = [
    ["||"], ["^^"], ["&&"], ["|"], ["^"], ["&"], ["==", "!="], ["<", ">", "<=", ">="], ["<<", ">>"], ["+", "-"], ["*", "/", "%"],
];
/** @transient(a constant table, never written) */
const ASSIGNMENTS = new Set(["=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<=", ">>="]);
/** @transient(a constant table, never written) */
const INTERPOLATIONS = new Set(["flat", "smooth", "noperspective"]);
/** @transient(a constant table, never written) */
const PRECISIONS = new Set(["highp", "mediump", "lowp"]);
const SWIZZLE_SETS = ["xyzw", "rgba", "stpq"];

const isConstant = (expr: Expr): expr is ConstantExpr => expr.op === "const";

export interface ParseOptions { limits?: GlslLimits }

export function parseShader(source: PreprocessResult, stage: ShaderStage, options: ParseOptions = {}): ShaderUnit {
    return new Parser(source, stage, options.limits ?? DEFAULT_LIMITS).parse();
}

class Parser {
    private readonly tokens: readonly Token[];
    private at = 0;
    private readonly scopes: Map<string, GlslSymbol>[] = [new Map()];
    private readonly globals: Variable[] = [];
    private readonly builtins = new Map<string, Variable>();
    private readonly functions: FunctionSymbol[] = [];
    private readonly warnings: Diagnostic[];
    private originUpperLeft = false;
    private pixelCenterInteger = false;
    private rowMajorDefault = false;
    private currentReturn: GlslType = VOID;
    private loopDepth = 0;
    private switchDepth = 0;

    constructor(private readonly source: PreprocessResult, private readonly stage: ShaderStage, private readonly limits: GlslLimits) {
        this.tokens = source.tokens;
        this.warnings = [...source.warnings];
    }

    parse(): ShaderUnit {
        while (this.peek().kind !== "eof") this.externalDeclaration();
        for (const variable of [...this.globals, ...this.builtins.values()]) this.settleArraySize(variable);
        const { version, profile } = this.source;
        const { stage, globals, builtins, functions, originUpperLeft, pixelCenterInteger, warnings } = this;
        return { stage, version, profile, globals, builtins, functions, originUpperLeft, pixelCenterInteger, warnings };
    }

    private settleArraySize(variable: Variable): void {
        const { type } = variable;
        if (type.kind === "array" && type.length === null) {
            variable.type = { kind: "array", element: type.element, length: Math.max(1, variable.maxIndex + 1) };
        }
    }

    // ---- tokens

    private peek(ahead = 0): Token {
        return this.tokens[Math.min(this.at + ahead, this.tokens.length - 1)];
    }

    private next(): Token {
        const token = this.peek();
        this.at++;
        return token;
    }

    private is(text: string, ahead = 0): boolean {
        const token = this.peek(ahead);
        return token.text === text && token.kind !== "number";
    }

    private accept(text: string): boolean {
        if (!this.is(text)) return false;
        this.at++;
        return true;
    }

    private expect(text: string): Token {
        if (this.is(text)) return this.next();
        throw this.error(`syntax error, unexpected '${this.peek().text}', expected '${text}'`);
    }

    private identifier(): Token {
        if (this.peek().kind === "ident") return this.next();
        throw this.error(`syntax error, unexpected '${this.peek().text}', expected a name`);
    }

    private error(message: string, line = this.peek().line): GlslError {
        return new GlslError(line, message);
    }

    // ---- scopes

    private lookup(name: string): GlslSymbol | null {
        for (let i = this.scopes.length - 1; i >= 0; i--) {
            const symbol = this.scopes[i].get(name);
            if (symbol) return symbol;
        }
        return null;
    }

    private declare(name: string, symbol: GlslSymbol, line: number): void {
        const scope = this.scopes[this.scopes.length - 1];
        if (scope.has(name)) throw this.error(`"${name}" is already declared in this scope`, line);
        scope.set(name, symbol);
    }

    private scoped<T>(body: () => T): T {
        this.scopes.push(new Map());
        try {
            return body();
        } finally {
            this.scopes.pop();
        }
    }

    private newVariable(name: string, type: GlslType, storage: VariableStorage, line: number, readOnly = false): Variable {
        return {
            name, type, storage, line, readOnly, constant: null, init: null, direction: "in", written: false,
            interpolation: "smooth", centroid: false, location: null, builtin: false, block: null, maxIndex: -1,
        };
    }

    // ---- types and qualifiers

    private typeNamed(name: string): GlslType | null {
        const type = TYPE_NAMES.get(name);
        if (type) {
            // Free names before 1.30.
            const unsigned = name === "uint" || name.startsWith("uvec");
            return unsigned && this.source.version < 130 && !this.source.extensions.has("GL_EXT_gpu_shader4") ? null : type;
        }
        const symbol = this.lookup(name);
        if (symbol) return symbol.kind === "type" ? symbol.type : null;
        return isBuiltinStruct(name) ? builtinType(name, this.limits) : null;
    }

    private isTypeStart(ahead = 0): boolean {
        const token = this.peek(ahead);
        return token.kind === "ident" && (token.text === "struct" || this.typeNamed(token.text) !== null);
    }

    private qualifiers(): Qualifiers {
        const result: Qualifiers = {
            line: this.peek().line, any: false, constant: false, storage: null, interpolation: null, centroid: false,
            invariant: false, layout: null,
        };
        for (;; result.any = true) {
            const token = this.peek();
            if (token.kind !== "ident" || !this.qualifier(token.text, result)) return result;
        }
    }

    private qualifier(name: string, result: Qualifiers): boolean {
        if (name === "layout") {
            if (!this.is("(", 1)) return false;
            this.layout(result);
            return true;
        }
        switch (name) {
            case "const": result.constant = true; break;
            case "in": case "out":
                result.storage = result.storage && result.storage !== name ? "inout" : name;
                break;
            case "inout": case "uniform": case "attribute": case "varying": result.storage = name; break;
            case "centroid": result.centroid = true; break;
            case "invariant": case "precise": result.invariant = true; break;
            default:
                // Ordinary names in old shaders; as qualifiers they always have another word after them.
                if (this.peek(1).kind !== "ident") return false;
                if (INTERPOLATIONS.has(name)) result.interpolation = name as Interpolation;
                else if (!PRECISIONS.has(name)) return false;
        }
        this.next();
        return true;
    }

    private layout(result: Qualifiers): void {
        this.next();
        this.expect("(");
        const layout = result.layout ??= new Map();
        do {
            const name = this.identifier().text;
            layout.set(name, this.accept("=") ? this.constantInteger("a layout value") : null);
        } while (this.accept(","));
        this.expect(")");
    }

    private constantInteger(what: string): number {
        const { line } = this.peek();
        const expr = this.conditional();
        if (!isConstant(expr) || expr.type !== INT && expr.type !== UINT) {
            throw this.error(`${what} must be a constant integer expression`, line);
        }
        return expr.value[0];
    }

    private type(): GlslType {
        if (this.accept("struct")) return this.arraySuffix(this.structDefinition());
        const token = this.identifier();
        const type = this.typeNamed(token.text);
        if (!type) throw this.error(`undefined type "${token.text}"`, token.line);
        return this.arraySuffix(type);
    }

    /** `float[2] a[3]` is three arrays of two: the first bracket is the outermost dimension. */
    private arraySuffix(element: GlslType): GlslType {
        if (!this.accept("[")) return element;
        const { line } = this.peek();
        const length = this.is("]") ? null : this.constantInteger("an array size");
        if (length !== null && length <= 0) throw this.error("an array size must be positive", line);
        this.expect("]");
        const inner = this.arraySuffix(element);
        if (inner.kind === "void") throw this.error("an array of void", line);
        return { kind: "array", element: inner, length };
    }

    private structDefinition(): StructType {
        const name = this.is("{") ? "" : this.identifier().text;
        const type: StructType = { kind: "struct", name, fields: this.members() };
        if (name) this.declare(name, { kind: "type", type }, this.peek().line);
        return type;
    }

    private members(rowMajorDefault = false): StructField[] {
        const fields: StructField[] = [];
        this.expect("{");
        while (!this.accept("}")) {
            const { layout } = this.qualifiers();
            const rowMajor = layout?.has("row_major") || rowMajorDefault && !layout?.has("column_major");
            const base = this.type();
            do {
                const { text, line } = this.identifier();
                const type = this.arraySuffix(base);
                if (type.kind === "void") throw this.error(`"${text}" has type void`, line);
                if (fields.some(field => field.name === text)) throw this.error(`duplicate member "${text}"`, line);
                fields.push(rowMajor ? { name: text, type, rowMajor } : { name: text, type });
            } while (this.accept(","));
            this.expect(";");
        }
        if (!fields.length) throw this.error("a structure needs a member");
        return fields;
    }

    // ---- global scope

    private externalDeclaration(): void {
        if (this.accept(";") || this.precisionStatement()) return;
        const qualifiers = this.qualifiers();
        if (qualifiers.any && this.accept(";")) return this.defaultLayout(qualifiers);
        if (this.peek().kind === "ident" && this.is("{", 1) && !this.is("struct")) return this.interfaceBlock(qualifiers);
        if (qualifiers.any && !this.isTypeStart()) return this.requalify(qualifiers);
        const base = this.type();
        if (this.accept(";")) return;
        const name = this.identifier();
        if (this.is("(")) return this.functionDeclaration(base, name);
        this.globalDeclarators(qualifiers, base, name);
    }

    private precisionStatement(): boolean {
        if (!this.is("precision") || this.peek(1).kind !== "ident") return false;
        this.at += 2;
        this.type();
        this.expect(";");
        return true;
    }

    /** `layout(…) uniform;` sets what later blocks start from. */
    private defaultLayout({ layout, storage }: Qualifiers): void {
        if (storage === "uniform" && layout) this.rowMajorDefault = layout.has("row_major") || this.rowMajorDefault && !layout.has("column_major");
    }

    /** `invariant gl_Position, uv;` */
    private requalify(qualifiers: Qualifiers): void {
        do {
            const { text, line } = this.identifier();
            const variable = this.variableNamed(text);
            if (!variable) throw this.error(`undefined variable "${text}"`, line);
            if (qualifiers.interpolation) variable.interpolation = qualifiers.interpolation;
            variable.centroid ||= qualifiers.centroid;
        } while (this.accept(","));
        this.expect(";");
    }

    private variableNamed(name: string): Variable | null {
        const symbol = this.lookup(name);
        if (symbol) return symbol.kind === "variable" ? symbol.variable : null;
        return this.builtin(name);
    }

    private builtin(name: string): Variable | null {
        const known = this.builtins.get(name);
        if (known) return known;
        const found = builtinVariable(name, this.stage);
        if (!found) return null;
        const variable: Variable = {
            ...this.newVariable(name, builtinType(found.type, this.limits), found.storage, 0), builtin: true,
        };
        this.builtins.set(name, variable);
        return variable;
    }

    private globalStorage({ storage, line }: Qualifiers): VariableStorage {
        const vertex = this.stage === "vertex";
        switch (storage) {
            case null: return "global";
            case "attribute":
                if (!vertex) throw this.error("attributes exist in vertex shaders only", line);
                return "in";
            case "varying": return vertex ? "out" : "in";
            case "inout": throw this.error("a global variable cannot be inout", line);
            default: return storage;
        }
    }

    private globalDeclarators(qualifiers: Qualifiers, base: GlslType, first: Token): void {
        const storage = this.globalStorage(qualifiers);
        for (let name = first; ; name = this.identifier()) {
            const type = this.arraySuffix(base);
            const variable = name.text.startsWith("gl_") ? this.redeclareBuiltin(name, type, storage, qualifiers)
                : this.declareGlobal(name, type, storage, qualifiers.constant);
            if (qualifiers.interpolation) variable.interpolation = qualifiers.interpolation;
            variable.centroid ||= qualifiers.centroid;
            variable.location = qualifiers.layout?.get("location") ?? variable.location;
            if (this.accept("=")) this.initialize(variable);
            else if (qualifiers.constant) throw this.error(`const "${name.text}" needs an initializer`, name.line);
            if (!this.accept(",")) break;
        }
        this.expect(";");
    }

    private declareGlobal(name: Token, type: GlslType, storage: VariableStorage, constant: boolean): Variable {
        this.checkVariableType(name, type, storage);
        const earlier = this.scopes[0].get(name.text);
        if (earlier?.kind === "variable" && !constant) {
            const { variable } = earlier;
            if (variable.storage === storage && this.adoptArraySize(variable, type)) return variable;
        }
        const variable = this.newVariable(name.text, type, storage, name.line, constant || storage === "in" || storage === "uniform");
        this.declare(name.text, { kind: "variable", variable }, name.line);
        this.globals.push(variable);
        return variable;
    }

    /** A redeclaration may repeat the type or size an array that had no size. */
    private adoptArraySize(variable: Variable, type: GlslType): boolean {
        if (sameType(variable.type, type)) return true;
        if (variable.type.kind !== "array" || type.kind !== "array" || !sameType(variable.type.element, type.element)) return false;
        if (type.length === null) return true;
        if (variable.type.length !== null && !variable.builtin || type.length <= variable.maxIndex) return false;
        variable.type = type;
        return true;
    }

    private redeclareBuiltin(name: Token, type: GlslType, storage: VariableStorage, { layout }: Qualifiers): Variable {
        const variable = this.builtin(name.text);
        if (!variable) throw this.error(`"${name.text}": names that begin with gl_ are reserved`, name.line);
        if (storage !== "global" && storage !== variable.storage || !this.adoptArraySize(variable, type)) {
            throw this.error(`"${name.text}" is redeclared as something else`, name.line);
        }
        if (name.text === "gl_FragCoord" && layout) {
            this.originUpperLeft ||= layout.has("origin_upper_left");
            this.pixelCenterInteger ||= layout.has("pixel_center_integer");
        }
        return variable;
    }

    private checkVariableType({ text, line }: Token, type: GlslType, storage: VariableStorage): void {
        if (type.kind === "void") throw this.error(`"${text}" has type void`, line);
        if (containsSampler(type) && storage !== "uniform" && storage !== "param") {
            throw this.error(`sampler "${text}" must be a uniform or a parameter`, line);
        }
        if ((storage === "in" || storage === "out") && this.mentions(type, "bool")) {
            throw this.error(`"${text}": shader inputs and outputs cannot be bool`, line);
        }
    }

    private mentions(type: GlslType, scalar: ScalarName): boolean {
        if (type.kind === "array") return this.mentions(type.element, scalar);
        if (type.kind === "struct") return type.fields.some(field => this.mentions(field.type, scalar));
        return scalarOf(type) === scalar;
    }

    private initialize(variable: Variable): void {
        const { line } = this.peek();
        if (variable.storage === "in" || variable.storage === "out") throw this.error(`"${variable.name}" cannot have an initializer`, line);
        const value = this.assignment();
        if (variable.type.kind === "array" && variable.type.length === null && value.type.kind === "array") {
            variable.type = value.type;
        }
        variable.init = this.convertTo(value, variable.type, line);
        const constant = this.constantOf(variable.init);
        if (variable.storage === "uniform") {
            if (!constant) throw this.error(`the initializer of "${variable.name}" is not constant`, line);
        } else if (variable.readOnly && constant) variable.constant = constant;
    }

    private interfaceBlock(qualifiers: Qualifiers): void {
        const name = this.identifier();
        const { storage, layout } = qualifiers;
        if (storage !== "uniform" && storage !== "in" && storage !== "out") {
            throw this.error(`syntax error, unexpected '${name.text}'`, name.line);
        }
        const rowMajor = layout?.has("row_major") || this.rowMajorDefault && !layout?.has("column_major");
        const fields = this.members(rowMajor);
        const instance = this.peek().kind === "ident" ? this.next().text : null;
        const type: StructType = { kind: "struct", name: name.text, fields };
        const full = instance ? this.arraySuffix(type) : type;
        this.expect(";");
        if (name.text === "gl_PerVertex") return;
        if (fields.some(field => containsSampler(field.type))) throw this.error("a block cannot hold samplers", name.line);
        const block: InterfaceBlock = { name: name.text, instance, type, binding: layout?.get("binding") ?? null };
        const variable: Variable = {
            ...this.newVariable(instance ?? name.text, full, storage, name.line, storage !== "out"), block,
            interpolation: qualifiers.interpolation ?? "smooth", centroid: qualifiers.centroid,
        };
        this.globals.push(variable);
        if (instance) this.declare(instance, { kind: "variable", variable }, name.line);
        else fields.forEach((field, i) => this.declare(field.name, { kind: "member", block: variable, field: i }, name.line));
    }

    // ---- functions

    private functionDeclaration(returnType: GlslType, name: Token): void {
        const params = this.parameters();
        const key = `${name.text}(${params.map(param => typeName(param.type)).join(",")})`;
        const symbol = this.scopes[0].get(name.text);
        if (symbol && symbol.kind !== "functions") throw this.error(`"${name.text}" is already declared`, name.line);
        const overloads = symbol?.overloads ?? [];
        if (!symbol) this.scopes[0].set(name.text, { kind: "functions", overloads });
        let target = overloads.find(overload => overload.key === key);
        if (target && !sameType(target.returnType, returnType)) {
            throw this.error(`"${name.text}" was declared with another return type`, name.line);
        }
        if (!target) {
            target = { name: name.text, key, returnType, params, body: null, line: name.line };
            overloads.push(target);
            this.functions.push(target);
        }
        if (this.accept(";")) return;
        if (target.body) throw this.error(`"${name.text}" already has a body`, name.line);
        if (name.text === "main" && (params.length || returnType !== VOID)) throw this.error("main must be void main()", name.line);
        target.params = params;
        this.currentReturn = returnType;
        target.body = this.scoped(() => {
            for (const param of params) if (param.name) this.declare(param.name, { kind: "variable", variable: param }, param.line);
            return this.compoundStatement();
        });
    }

    private parameters(): Variable[] {
        this.expect("(");
        const params: Variable[] = [];
        if (this.is("void") && this.is(")", 1)) this.next();
        while (!this.accept(")")) {
            if (params.length) this.expect(",");
            const { constant, storage, line } = this.qualifiers();
            const base = this.type();
            const name = this.peek().kind === "ident" ? this.next().text : "";
            const type = this.arraySuffix(base);
            this.checkVariableType({ ...this.peek(), text: name, line }, type, "param");
            const param = this.newVariable(name, type, "param", line, constant);
            if (storage === "out" || storage === "inout") param.direction = storage;
            if (param.direction !== "in" && containsSampler(type)) throw this.error("a sampler cannot be an out parameter", line);
            params.push(param);
        }
        return params;
    }

    // ---- statements

    /** A block whose scope the caller has opened. */
    private compoundStatement(): Statement {
        const body: Statement[] = [];
        this.expect("{");
        while (!this.accept("}")) {
            if (this.peek().kind === "eof") throw this.error("syntax error, missing '}'");
            body.push(...this.statement());
        }
        return { kind: "block", body };
    }

    private nestedStatement(): Statement {
        return this.scoped(() => this.is("{") ? this.compoundStatement() : { kind: "block", body: this.statement() });
    }

    /** One declaration can make several statements. */
    private statement(): Statement[] {
        const token = this.peek();
        if (token.kind !== "ident") {
            if (this.accept(";")) return [];
            if (token.text === "{") return [this.nestedStatement()];
            return [this.expressionStatement()];
        }
        switch (token.text) {
            case "if": return [this.ifStatement()];
            case "for": return [this.forStatement()];
            case "while": return [this.whileStatement()];
            case "do": return [this.doStatement()];
            case "switch":
                if (this.is("(", 1)) return [this.switchStatement()];
                break;
            case "return": return [this.returnStatement()];
            case "break": case "continue": {
                if (!this.loopDepth && !(token.text === "break" && this.switchDepth)) throw this.error(`'${token.text}' outside a loop`);
                this.next();
                this.expect(";");
                return [{ kind: token.text }];
            }
            case "discard": {
                if (this.stage !== "fragment") throw this.error("'discard' is for fragment shaders only");
                this.next();
                this.expect(";");
                return [{ kind: "discard" }];
            }
        }
        if (this.precisionStatement()) return [];
        return this.isDeclaration() ? this.localDeclaration() : [this.expressionStatement()];
    }

    private isDeclaration(): boolean {
        const token = this.peek();
        if (this.peek(1).kind === "ident" && (token.text === "const" || PRECISIONS.has(token.text))) return true;
        if (!this.isTypeStart()) return false;
        // `vec2(…)` and `float[2](…)` are constructors.
        let ahead = 1;
        while (this.is("[", ahead)) {
            for (let depth = 0; ; ahead++) {
                if (this.is("[", ahead)) depth++;
                else if (this.is("]", ahead) && --depth === 0) break;
                else if (this.peek(ahead).kind === "eof") return false;
            }
            ahead++;
        }
        return !this.is("(", ahead);
    }

    private expressionStatement(): Statement {
        const expr = this.expression();
        this.expect(";");
        return { kind: "expression", expr };
    }

    private localDeclaration(): Statement[] {
        const { constant } = this.qualifiers();
        const base = this.type();
        const statements: Statement[] = [];
        if (this.accept(";")) return statements;
        do {
            const name = this.identifier();
            const type = this.arraySuffix(base);
            this.checkVariableType(name, type, "local");
            const variable = this.newVariable(name.text, type, "local", name.line, constant);
            if (this.accept("=")) this.initialize(variable);
            else if (constant) throw this.error(`const "${name.text}" needs an initializer`, name.line);
            // The name is not visible in its own initializer.
            this.declare(name.text, { kind: "variable", variable }, name.line);
            if (variable.type.kind === "array" && variable.type.length === null) {
                throw this.error(`array "${name.text}" needs a size`, name.line);
            }
            statements.push({ kind: "declare", variable, init: variable.init });
        } while (this.accept(","));
        this.expect(";");
        return statements;
    }

    private conditionExpression(): Expr {
        const { line } = this.peek();
        const expr = this.expression();
        if (expr.type !== BOOL) throw this.error(`a condition must be bool, not ${typeName(expr.type)}`, line);
        return expr;
    }

    private ifStatement(): Statement {
        this.next();
        this.expect("(");
        const condition = this.conditionExpression();
        this.expect(")");
        const then = this.nestedStatement();
        const otherwise = this.accept("else") ? this.nestedStatement() : null;
        return { kind: "if", condition, then, otherwise };
    }

    private loopBody(): Statement {
        this.loopDepth++;
        try {
            return this.nestedStatement();
        } finally {
            this.loopDepth--;
        }
    }

    /** `while (bool more = next())` tests a variable of the loop body. */
    private loopCondition(): { condition: Expr | null; prologue: Statement[] } {
        if (!this.isDeclaration()) return { condition: this.conditionExpression(), prologue: [] };
        const base = this.type();
        const name = this.identifier();
        const variable = this.newVariable(name.text, base, "local", name.line);
        this.expect("=");
        this.initialize(variable);
        this.declare(name.text, { kind: "variable", variable }, name.line);
        if (base !== BOOL) throw this.error("a condition must be bool", name.line);
        const test: Expr = { op: "unary", operator: "!", operand: this.variableExpr(variable, name.line), type: BOOL, line: name.line };
        return {
            condition: null,
            prologue: [
                { kind: "declare", variable, init: variable.init },
                { kind: "if", condition: test, then: { kind: "break" }, otherwise: null },
            ],
        };
    }

    private forStatement(): Statement {
        this.next();
        this.expect("(");
        return this.scoped(() => {
            const init = this.accept(";") ? [] : this.isDeclaration() ? this.localDeclaration() : [this.expressionStatement()];
            const { condition, prologue } = this.is(";") ? { condition: null, prologue: [] } : this.loopCondition();
            this.expect(";");
            const step = this.is(")") ? null : this.expression();
            this.expect(")");
            const body = this.loopBody();
            return { kind: "loop", init, condition, step, body: this.prepend(prologue, body), testFirst: true };
        });
    }

    private whileStatement(): Statement {
        this.next();
        this.expect("(");
        return this.scoped(() => {
            const { condition, prologue } = this.loopCondition();
            this.expect(")");
            const body = this.loopBody();
            return { kind: "loop", init: [], condition, step: null, body: this.prepend(prologue, body), testFirst: true };
        });
    }

    private prepend(prologue: Statement[], body: Statement): Statement {
        return prologue.length ? { kind: "block", body: [...prologue, body] } : body;
    }

    private doStatement(): Statement {
        this.next();
        const body = this.loopBody();
        this.expect("while");
        this.expect("(");
        const condition = this.conditionExpression();
        this.expect(")");
        this.expect(";");
        return { kind: "loop", init: [], condition, step: null, body, testFirst: false };
    }

    private switchStatement(): Statement {
        this.next();
        this.expect("(");
        const { line } = this.peek();
        const value = this.expression();
        if (value.type !== INT && value.type !== UINT) throw this.error("a switch needs an integer", line);
        this.expect(")");
        this.expect("{");
        this.switchDepth++;
        const cases = this.scoped(() => {
            const list: SwitchCase[] = [];
            while (!this.accept("}")) {
                const labels: (number | null)[] = [];
                for (;;) {
                    if (this.accept("default")) labels.push(null);
                    else if (this.accept("case")) labels.push(this.constantInteger("a case label"));
                    else break;
                    this.expect(":");
                }
                if (!labels.length) throw this.error("a statement in a switch needs a case label");
                const body: Statement[] = [];
                while (!this.is("case") && !this.is("default") && !this.is("}")) {
                    if (this.peek().kind === "eof") throw this.error("syntax error, missing '}'");
                    body.push(...this.statement());
                }
                list.push({ labels, body });
            }
            return list;
        });
        this.switchDepth--;
        const labels = cases.flatMap(entry => entry.labels);
        if (new Set(labels).size !== labels.length) throw this.error("duplicate case label", line);
        return { kind: "switch", value, cases };
    }

    private returnStatement(): Statement {
        const { line } = this.next();
        if (this.accept(";")) {
            if (this.currentReturn !== VOID) throw this.error("a return value is missing", line);
            return { kind: "return", value: null };
        }
        const value = this.expression();
        this.expect(";");
        if (this.currentReturn === VOID) throw this.error("a void function returns a value", line);
        return { kind: "return", value: this.convertTo(value, this.currentReturn, line) };
    }

    // ---- expressions

    private expression(): Expr {
        let expr = this.assignment();
        while (this.is(",")) {
            const { line } = this.next();
            const second = this.assignment();
            expr = { op: "comma", first: expr, second, type: second.type, line };
        }
        return expr;
    }

    private assignment(): Expr {
        const target = this.conditional();
        const token = this.peek();
        if (token.kind !== "op" || !ASSIGNMENTS.has(token.text)) return target;
        this.next();
        this.markWritten(target, token.line);
        const value = this.assignment();
        if (token.text === "=") {
            return { op: "assign", target, operator: null, value: this.convertTo(value, target.type, token.line), type: target.type, line: token.line };
        }
        const operator = token.text.slice(0, -1) as BinaryOperator;
        // Checks the operands; the converted right one is what the assignment keeps.
        const combined = this.binary(operator, target, value, token.line, false);
        if (combined.op !== "binary" || !sameType(combined.type, target.type)) {
            throw this.error(`cannot assign ${typeName(combined.type)} to ${typeName(target.type)}`, token.line);
        }
        return { op: "assign", target, operator, value: combined.right, type: target.type, line: token.line };
    }

    /** The variable an l-value stores into; throws for anything that is not one. */
    private markWritten(target: Expr, line: number): void {
        let expr = target;
        for (;;) {
            if (expr.op === "swizzle") {
                const { components } = expr;
                if (new Set(components).size !== components.length) throw this.error("a component is assigned twice", line);
                expr = expr.base;
            } else if (expr.op === "field" || expr.op === "index") expr = expr.base;
            else break;
        }
        if (expr.op !== "var") throw this.error("the left side cannot be assigned", line);
        const { variable } = expr;
        if (variable.readOnly || variable.storage === "in" || variable.storage === "uniform" || containsSampler(target.type)) {
            throw this.error(`"${variable.name}" cannot be assigned`, line);
        }
        variable.written = true;
    }

    private conditional(): Expr {
        const condition = this.binaryLevel(0);
        if (!this.is("?")) return condition;
        const { line } = this.next();
        if (condition.type !== BOOL) throw this.error("the condition of ?: must be bool", line);
        const first = this.expression();
        this.expect(":");
        const second = this.assignment();
        const [yes, no] = this.unify(first, second);
        if (!sameType(yes.type, no.type) || yes.type === VOID) {
            throw this.error(`?: between ${typeName(first.type)} and ${typeName(second.type)}`, line);
        }
        if (isConstant(condition) && isConstant(yes) && isConstant(no)) return condition.value[0] ? yes : no;
        return { op: "conditional", condition, yes, no, type: yes.type, line };
    }

    private binaryLevel(level: number): Expr {
        if (level === BINARY_LEVELS.length) return this.unary();
        let left = this.binaryLevel(level + 1);
        for (;;) {
            const token = this.peek();
            if (token.kind !== "op" || !BINARY_LEVELS[level].includes(token.text)) return left;
            this.next();
            const right = this.binaryLevel(level + 1);
            left = level < 3 ? this.logical(token.text as "&&", left, right, token.line)
                : this.binary(token.text as BinaryOperator, left, right, token.line);
        }
    }

    private logical(operator: "&&" | "||" | "^^", left: Expr, right: Expr, line: number): Expr {
        if (left.type !== BOOL || right.type !== BOOL) throw this.badOperands(operator, left, right, line);
        if (isConstant(left) && isConstant(right)) {
            const [a, b] = [left.value[0], right.value[0]];
            return this.constant(BOOL, [operator === "&&" ? a & b : operator === "||" ? a | b : a ^ b], line);
        }
        return { op: "logical", operator, left, right, type: BOOL, line };
    }

    private badOperands(operator: string, left: Expr, right: Expr, line: number): GlslError {
        return this.error(`operator ${operator} does not take ${typeName(left.type)} and ${typeName(right.type)}`, line);
    }

    private constant(type: GlslType, value: ConstantValue, line: number): ConstantExpr {
        return { op: "const", type, value, line };
    }

    /** Converts both sides to their common scalar type where they differ. */
    private unify(left: Expr, right: Expr): [Expr, Expr] {
        const a = scalarOf(left.type);
        const b = scalarOf(right.type);
        if (a === null || b === null || a === b) return [left, right];
        const scalar = commonScalar(a, b);
        if (!scalar) return [left, right];
        const cast = (expr: Expr): Expr => expr.type.kind === "matrix" ? expr
            : this.convert(expr, vectorType(scalar, componentCount(expr.type)));
        return [cast(left), cast(right)];
    }

    private binary(operator: BinaryOperator, a: Expr, b: Expr, line: number, fold = true): Expr {
        const shift = operator === "<<" || operator === ">>";
        const [left, right] = shift ? [a, b] : this.unify(a, b);
        const type = this.binaryType(operator, left, right);
        if (!type) throw this.badOperands(operator, a, b, line);
        if (fold && isConstant(left) && isConstant(right)) {
            const value = foldBinary(operator, left, right, type);
            if (value) return this.constant(type, value, line);
        }
        return { op: "binary", operator, left, right, type, line };
    }

    private binaryType(operator: BinaryOperator, left: Expr, right: Expr): GlslType | null {
        const [a, b] = [left.type, right.type];
        if (operator === "==" || operator === "!=") return sameType(a, b) && a !== VOID && !containsSampler(a) ? BOOL : null;
        if (!isNumeric(a) || !isNumeric(b)) return null;
        const scalar = scalarOf(a)!;
        const integerOnly = "%&|^<<>>".includes(operator) && operator !== "<" && operator !== ">";
        if (integerOnly && (!isInteger(a) || !isInteger(b)) || scalar === "bool") return null;
        if (operator === "<<" || operator === ">>") {
            return b.kind === "scalar" || sameSize(a, b) ? a : null;
        }
        if (scalar !== scalarOf(b)) return null;
        if (operator === "<" || operator === ">" || operator === "<=" || operator === ">=") {
            return a.kind === "scalar" && b.kind === "scalar" ? BOOL : null;
        }
        if (a.kind === "scalar") return b;
        if (b.kind === "scalar") return a;
        if (operator === "*" && (a.kind === "matrix" || b.kind === "matrix")) {
            const [cols, rows] = a.kind === "matrix" ? [a.cols, a.rows] : [a.size, 1];
            const [rightCols, rightRows] = b.kind === "matrix" ? [b.cols, b.rows] : [1, b.size];
            if (cols !== rightRows) return null;
            return rows === 1 ? vectorType("float", rightCols) : rightCols === 1 ? vectorType("float", rows) : matrixType(rightCols, rows);
        }
        return a === b ? a : null;
    }

    private unary(): Expr {
        const token = this.peek();
        if (token.kind === "op") switch (token.text) {
            case "+": case "-": case "!": case "~": {
                this.next();
                const operand = this.unary();
                const { type } = operand;
                const valid = token.text === "!" ? type === BOOL : token.text === "~" ? isInteger(type)
                    : isNumeric(type) && scalarOf(type) !== "bool";
                if (!valid) throw this.error(`operator ${token.text} does not take ${typeName(type)}`, token.line);
                if (token.text === "+") return operand;
                const operator = token.text as "-";
                if (isConstant(operand)) return this.constant(type, foldUnary(operator, operand), token.line);
                return { op: "unary", operator, operand, type, line: token.line };
            }
            case "++": case "--": {
                this.next();
                return this.stepExpr(this.unary(), token, true);
            }
        }
        return this.postfix(this.primary());
    }

    private stepExpr(target: Expr, token: Token, prefix: boolean): Expr {
        this.markWritten(target, token.line);
        if (!isNumeric(target.type) || scalarOf(target.type) === "bool") {
            throw this.error(`operator ${token.text} does not take ${typeName(target.type)}`, token.line);
        }
        return { op: "step", target, delta: token.text === "++" ? 1 : -1, prefix, type: target.type, line: token.line };
    }

    private postfix(primary: Expr): Expr {
        let expr = primary;
        for (;;) {
            const token = this.peek();
            if (token.kind !== "op") return expr;
            if (token.text === "[") {
                this.next();
                const index = this.expression();
                this.expect("]");
                expr = this.index(expr, index, token.line);
            } else if (token.text === ".") {
                this.next();
                expr = this.member(expr, this.identifier());
            } else if (token.text === "++" || token.text === "--") {
                this.next();
                expr = this.stepExpr(expr, token, false);
            } else return expr;
        }
    }

    private index(base: Expr, index: Expr, line: number): Expr {
        const type = elementType(base.type);
        if (!type) throw this.error(`${typeName(base.type)} cannot be indexed`, line);
        if (index.type !== INT && index.type !== UINT) throw this.error(`an index must be an integer, not ${typeName(index.type)}`, line);
        const count = elementCount(base.type);
        if (isConstant(index)) {
            const at = index.value[0];
            if (at < 0 || count !== null && at >= count) throw this.error(`index ${at} is out of range`, line);
            if (count === null && base.op === "var") base.variable.maxIndex = Math.max(base.variable.maxIndex, at);
            const value = this.constantOf(base);
            if (value) return this.constant(type, foldIndex({ type: base.type, value }, at), line);
        } else if (count === null && base.op === "var") {
            if (!base.variable.builtin) throw this.error(`array "${base.variable.name}" needs a size`, line);
            base.variable.maxIndex = this.limits.MaxTextureCoords - 1;
        }
        return { op: "index", base, index, type, line };
    }

    private constantOf(expr: Expr): ConstantValue | null {
        return isConstant(expr) ? expr.value : expr.op === "var" ? expr.variable.constant : null;
    }

    private member(base: Expr, name: Token): Expr {
        const { type } = base;
        if (name.text === "length" && this.is("(") && (type.kind === "array" || type.kind === "vector")) {
            this.next();
            this.expect(")");
            const length = elementCount(type);
            if (length === null) throw this.error("the array has no size yet", name.line);
            return this.constant(INT, [length], name.line);
        }
        if (type.kind === "struct") {
            const field = type.fields.findIndex(entry => entry.name === name.text);
            if (field < 0) throw this.error(`"${name.text}" is not a member of ${typeName(type)}`, name.line);
            return this.field(base, field, name.line);
        }
        if (type.kind !== "vector" && type.kind !== "scalar") {
            throw this.error(`"${name.text}": ${typeName(type)} has no members`, name.line);
        }
        const set = SWIZZLE_SETS.find(letters => letters.includes(name.text[0]));
        const components = [...name.text].map(letter => set?.indexOf(letter) ?? -1);
        if (components.length > 4 || components.some(at => at < 0 || at >= componentCount(type))) {
            throw this.error(`"${name.text}" is not a component selection of ${typeName(type)}`, name.line);
        }
        const result = vectorType(type.scalar, components.length);
        if (isConstant(base)) return this.constant(result, components.map(at => base.value[at]), name.line);
        return { op: "swizzle", base, components, type: result, line: name.line };
    }

    private field(base: Expr, field: number, line: number): Expr {
        const type = (base.type as StructType).fields[field].type;
        const value = this.constantOf(base);
        if (value) return this.constant(type, foldField({ type: base.type, value }, field), line);
        return { op: "field", base, field, type, line };
    }

    private variableExpr(variable: Variable, line: number): Expr {
        // A folded array stays a variable: a dynamic index needs something to address.
        if (variable.constant && isNumeric(variable.type)) return this.constant(variable.type, variable.constant, line);
        return { op: "var", variable, type: variable.type, line };
    }

    private primary(): Expr {
        const token = this.next();
        if (token.kind === "number") return this.literal(token);
        if (token.text === "(") {
            const expr = this.expression();
            this.expect(")");
            return expr;
        }
        if (token.kind !== "ident") throw this.error(`syntax error, unexpected '${token.text}'`, token.line);
        if (token.text === "true" || token.text === "false") return this.constant(BOOL, [token.text === "true" ? 1 : 0], token.line);
        const type = this.typeNamed(token.text);
        if (type) return this.constructor_(this.arraySuffix(type), token);
        if (this.is("(")) return this.call(token);
        const symbol = this.lookup(token.text);
        if (symbol?.kind === "variable") return this.variableExpr(symbol.variable, token.line);
        if (symbol?.kind === "member") {
            return this.field({ op: "var", variable: symbol.block, type: symbol.block.type, line: token.line }, symbol.field, token.line);
        }
        const builtin = symbol ? null : this.builtin(token.text);
        if (builtin) return this.variableExpr(builtin, token.line);
        const limit = builtinConstant(token.text, this.limits);
        if (limit !== null) return this.constant(INT, [limit], token.line);
        throw this.error(`undefined variable "${token.text}"`, token.line);
    }

    private literal({ text, line }: Token): Expr {
        const hex = /^0[xX]/.test(text);
        if (!hex && /[.eEfF]/.test(text)) return this.constant(FLOAT, [Math.fround(parseFloat(text))], line);
        const value = parseInteger(text);
        if (!Number.isInteger(value) || value > 0xffffffff) throw this.error(`the number ${text} is too large`, line);
        return /[uU]$/.test(text) ? this.constant(UINT, [value], line) : this.constant(INT, [value | 0], line);
    }

    private arguments_(): Expr[] {
        this.expect("(");
        const args: Expr[] = [];
        if (this.is("void") && this.is(")", 1)) this.next();
        while (!this.accept(")")) {
            if (args.length) this.expect(",");
            args.push(this.assignment());
        }
        return args;
    }

    // ---- conversions, constructors, calls

    private convert(expr: Expr, type: GlslType): Expr {
        if (expr.type === type) return expr;
        if (isConstant(expr)) return this.constant(type, foldConvert(expr.value, scalarOf(type)!), expr.line);
        return { op: "convert", operand: expr, type, line: expr.line };
    }

    private convertTo(expr: Expr, type: GlslType, line: number): Expr {
        if (sameType(expr.type, type)) return expr;
        const cost = conversionCost(expr.type, type);
        if (cost === null) throw this.error(`cannot convert ${typeName(expr.type)} to ${typeName(type)}`, line);
        if (cost > 1) this.warnings.push({ line, message: `implicit conversion of ${typeName(expr.type)} to ${typeName(type)}` });
        return this.convert(expr, type);
    }

    private constructor_(declared: GlslType, { line }: Token): Expr {
        let type = declared;
        const args = this.arguments_();
        if (type.kind === "array" && type.length === null) type = { kind: "array", element: type.element, length: args.length };
        const expected = type.kind === "array" ? args.map(() => (type as { element: GlslType }).element)
            : type.kind === "struct" ? type.fields.map(field => field.type) : null;
        let converted = args;
        if (expected) {
            const count = type.kind === "array" ? type.length : expected.length;
            if (args.length !== count) throw this.error(`${typeName(type)} takes ${count} values, not ${args.length}`, line);
            converted = args.map((arg, i) => this.convertTo(arg, expected[i], line));
        } else if (isNumeric(type)) {
            this.checkComponents(type, args, line);
            const scalar = scalarOf(type)!;
            converted = args.map(arg => isConstant(arg) && arg.type.kind !== "matrix"
                ? this.convert(arg, vectorType(scalar, componentCount(arg.type))) : arg);
        } else throw this.error(`${typeName(type)} cannot be constructed`, line);
        if (converted.every(isConstant)) return this.constant(type, foldConstruct(type, converted), line);
        if (converted.length === 1 && converted[0].type === type) return converted[0];
        return { op: "construct", args: converted, type, line };
    }

    private checkComponents(type: GlslType, args: readonly Expr[], line: number): void {
        const bad = args.find(arg => !isNumeric(arg.type));
        if (bad) throw this.error(`${typeName(type)} cannot be constructed from ${typeName(bad.type)}`, line);
        if (args.length === 1 && (args[0].type.kind === "scalar" || type.kind === "matrix" && args[0].type.kind === "matrix")) return;
        const needed = componentCount(type);
        let given = 0;
        for (const arg of args) {
            if (given >= needed) throw this.error(`too many values for ${typeName(type)}`, line);
            given += componentCount(arg.type);
        }
        if (given < needed) throw this.error(`too few values for ${typeName(type)}`, line);
    }

    private call(name: Token): Expr {
        const args = this.arguments_();
        const { line } = name;
        const symbol = this.scopes[0].get(name.text);
        const user = symbol?.kind === "functions" ? symbol.overloads : [];
        const [callee, userCost, ambiguous] = cheapest(user, overload => this.userCost(overload, args));
        const [builtin, builtinCost] = cheapest(builtinOverloads(name.text, this.stage), overload => this.builtinCost(overload, args));
        if (callee && (!builtin || userCost <= builtinCost)) {
            if (ambiguous) throw this.error(`the call of "${name.text}" is ambiguous`, line);
            const converted = args.map((arg, i) => {
                const param = callee.params[i];
                if (param.direction === "in") return this.convertTo(arg, param.type, line);
                this.markWritten(arg, line);
                return arg;
            });
            return { op: "call", callee, args: converted, type: callee.returnType, line };
        }
        if (builtin) return this.builtinCall(name.text, builtin, args, line);
        const types = args.map(arg => typeName(arg.type)).join(", ");
        const known = user.length || builtinOverloads(name.text, this.stage).length;
        throw this.error(known ? `no version of "${name.text}" takes (${types})` : `undefined function "${name.text}"`, line);
    }

    private builtinCall(name: string, overload: Overload, args: readonly Expr[], line: number): Expr {
        if (name === "ftransform") {
            const [matrix, vertex] = ["gl_ModelViewProjectionMatrix", "gl_Vertex"].map(part => this.variableExpr(this.builtin(part)!, line));
            return this.binary("*", matrix, vertex, line);
        }
        if (overload.out >= 0) this.markWritten(args[overload.out], line);
        const converted = args.map((arg, i) => this.convertTo(arg, overload.params[i], line));
        const { returns: type, texture } = overload;
        if (texture?.offset) {
            const offset = converted[converted.length - (texture.mode === "bias" ? 2 : 1)];
            if (!isConstant(offset)) throw this.error(`the offset of "${name}" must be constant`, line);
        }
        if (!texture && overload.out < 0 && converted.length && converted.every(isConstant)) {
            const value = foldBuiltin(name, converted, type);
            if (value) return this.constant(type, value, line);
        }
        return { op: "builtin", name, args: converted, texture, type, line };
    }

    private builtinCost(overload: Overload, args: readonly Expr[]): number | null {
        if (overload.params.length !== args.length) return null;
        let total = 0;
        for (let i = 0; i < args.length; i++) {
            const cost = conversionCost(args[i].type, overload.params[i]);
            if (cost === null || cost > 0 && i === overload.out) return null;
            total += cost;
        }
        return total;
    }

    private userCost({ params }: FunctionSymbol, args: readonly Expr[]): number | null {
        if (params.length !== args.length) return null;
        let total = 0;
        for (let i = 0; i < args.length; i++) {
            const { type, direction } = params[i];
            const argType = args[i].type;
            if (sameType(argType, type)) continue;
            // An out parameter converts on the way back.
            const cost = direction === "in" ? conversionCost(argType, type) : direction === "out" ? conversionCost(type, argType) : null;
            if (cost === null) return null;
            total += cost;
        }
        return total;
    }
}

const sameSize = (a: GlslType, b: GlslType): boolean =>
    a.kind === "vector" && b.kind === "vector" && a.size === b.size;

/** The candidate with the lowest cost, its cost, and whether another one is as good. */
function cheapest<T>(candidates: readonly T[], cost: (candidate: T) => number | null): [T | null, number, boolean] {
    let best: T | null = null;
    let bestCost = Infinity;
    let tie = false;
    for (const candidate of candidates) {
        const value = cost(candidate);
        if (value === null || value > bestCost) continue;
        tie = value === bestCost;
        if (!tie) [best, bestCost] = [candidate, value];
    }
    return [best, bestCost, tie];
}
