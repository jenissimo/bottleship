/**
 * WGSL of one shader stage from its checked tree.
 *
 * WGSL expressions have no side effects of their own, so an assignment, `++` or a call with
 * out arguments inside an expression becomes statements in front of it. Operands that come
 * before such a statement are saved first, which keeps the order of evaluation.
 */

import type {
    AssignExpr, BinaryOperator, BuiltinExpr, CallExpr, ConstructExpr, Expr, FunctionSymbol, ShaderStage, ShaderUnit,
    Statement, StepExpr, SwitchCase, Variable,
} from "./ast";
import { coordinateSize } from "./builtins";
import { HelperLibrary, TEXTURE_FLAG } from "./helpers";
import type { ProgramInterface } from "./interface";
import { loadPlace, placeField, placeIndex, WgslTypes, type UniformPlace } from "./layout";
import { GlslError } from "./preprocessor";
import {
    componentCount, containsSampler, FLOAT, isNumeric, isPureSampler, sameType, scalarOf, vectorType, VOID,
    type ArrayType, type GlslType, type MatrixType, type SamplerType, type ScalarName, type StructType,
} from "./types";

const LETTERS = "xyzw";
const swizzleText = (components: readonly number[]): string => components.map(at => LETTERS[at]).join("");

/** A name or a literal: safe to repeat. */
const isSimple = (text: string): boolean => /^-?[\w.]+$/.test(text);

/** The text a WGSL literal needs to read back the same float. */
function floatText(value: number): string {
    let text = String(value);
    for (let digits = 6; digits <= 9; digits++) {
        const candidate = value.toPrecision(digits);
        if (Math.fround(Number(candidate)) === value) { text = String(Number(candidate)); break; }
    }
    if (Object.is(value, -0)) text = "-0";
    return /[.e]/.test(text) ? `${text}f` : `${text}.0f`;
}

/** A sampler uniform, or an array or struct of them, by its uniform name. */
interface SamplerPath { readonly name: string; readonly type: GlslType }

/** What names mean inside one instance of a function. */
interface Frame {
    readonly names: Map<Variable, string>;
    readonly samplers: ReadonlyMap<Variable, SamplerPath>;
}

/** Something assignable: a WGSL reference and the components of it that are meant. */
interface Place { readonly ref: string; readonly swizzle: readonly number[] | null; readonly type: GlslType }

export class StageEmitter {
    readonly types = new WgslTypes();
    readonly helpers = new HelperLibrary(this.types);
    readonly functions: string[] = [];
    /** `in`, `out` and private globals the code names, with their WGSL names. */
    readonly globals = new Map<Variable, string>();
    readonly overrides = new Map<string, string>();
    readonly constants: string[] = [];
    usesDriver = false;

    private readonly globalsByName = new Map<string, Variable>();
    private readonly constantNames = new Map<Variable, string>();
    private readonly instances = new Map<string, string>();
    private readonly active = new Set<string>();
    private readonly taken = new Map<string, number>();
    private readonly effectMemo = new WeakMap<Expr, boolean>();
    private readonly impureMemo = new Map<FunctionSymbol, boolean>();
    private frame: Frame = { names: new Map(), samplers: new Map() };
    private lines: string[] = [];
    private depth = 1;
    private temporaries = 0;

    constructor(
        private readonly units: readonly ShaderUnit[], private readonly stage: ShaderStage,
        private readonly shared: ProgramInterface,
    ) {}

    /** Emits `main` and all it calls; answers the WGSL name of `main`. */
    emitMain(): string {
        const main = this.units.flatMap(unit => unit.functions).find(fn => fn.name === "main" && fn.body);
        if (!main) throw new GlslError(0, `the ${this.stage} shader has no main()`);
        return this.instance(main, new Map());
    }

    /** Statements that give globals their initial values, in declaration order. */
    emitInitializers(): string[] {
        const pending = this.units.flatMap(unit => unit.globals).filter(variable => variable.init && variable.storage === "global");
        const done = new Map<Variable, string[]>();
        // An initializer can bring further globals into use.
        for (let grew = true; grew;) {
            grew = false;
            for (const variable of pending) {
                if (done.has(variable) || !this.globals.has(variable)) continue;
                this.lines = [];
                this.push(`${this.globals.get(variable)} = ${this.expr(variable.init!)};`);
                done.set(variable, this.lines);
                grew = true;
            }
        }
        return pending.flatMap(variable => done.get(variable) ?? []);
    }

    /** WGSL name of a global; the first use of the name decides which declaration counts. */
    global(variable: Variable): string {
        const canonical = variable.readOnly && variable.storage === "global" ? variable
            : this.globalsByName.get(variable.name) ?? variable;
        if (canonical !== variable && !sameType(canonical.type, variable.type)) {
            throw new GlslError(variable.line, `"${variable.name}" has different types in the shaders of this stage`);
        }
        let name = this.globals.get(canonical);
        if (!name) {
            name = this.unique(`v_${variable.name}`);
            this.globals.set(canonical, name);
            this.globalsByName.set(variable.name, canonical);
        }
        return name;
    }

    override(name: string, declaration: string): string {
        this.overrides.set(name, declaration);
        return name;
    }

    // ---- text

    private push(line: string): void {
        this.lines.push("    ".repeat(this.depth) + line);
    }

    private nested<T>(body: () => T): T {
        this.depth++;
        try {
            return body();
        } finally {
            this.depth--;
        }
    }

    private unique(base: string): string {
        const count = this.taken.get(base) ?? 0;
        this.taken.set(base, count + 1);
        return count ? this.unique(`${base}_${count}`) : base;
    }

    private temporary(value: string): string {
        const name = `t${this.temporaries++}`;
        this.push(`let ${name} = ${value};`);
        return name;
    }

    private repeatable(value: string): string {
        return isSimple(value) ? value : this.temporary(value);
    }

    // ---- functions

    private bodyOf(fn: FunctionSymbol): FunctionSymbol {
        if (fn.body) return fn;
        const found = this.units.flatMap(unit => unit.functions).find(other => other.key === fn.key && other.body);
        if (!found) throw new GlslError(fn.line, `function "${fn.name}" has no body`);
        return found;
    }

    /** Samplers are not values in WGSL terms we can use, so a function is emitted once per set of them. */
    private instance(symbol: FunctionSymbol, samplers: ReadonlyMap<Variable, SamplerPath>): string {
        const fn = this.bodyOf(symbol);
        const key = [fn.key, ...[...samplers.values()].map(path => path.name)].join(" ");
        const known = this.instances.get(key);
        if (known) return known;
        if (this.active.has(fn.key)) throw new GlslError(fn.line, `"${fn.name}" calls itself`);
        this.active.add(fn.key);
        const name = this.unique(`f_${fn.name}`);
        const saved = { frame: this.frame, lines: this.lines, depth: this.depth };
        this.frame = { names: new Map(), samplers };
        this.lines = [];
        this.depth = 1;
        const params = fn.params.flatMap(param => this.parameter(param));
        const returns = fn.returnType === VOID ? "" : ` -> ${this.types.value(fn.returnType)}`;
        const ended = this.statement(fn.body!);
        if (!ended && returns) this.push(`return ${this.types.value(fn.returnType)}();`);
        this.functions.push([`fn ${name}(${params.join(", ")})${returns} {`, ...this.lines, "}"].join("\n"));
        ({ frame: this.frame, lines: this.lines, depth: this.depth } = saved);
        this.active.delete(fn.key);
        this.instances.set(key, name);
        return name;
    }

    private parameter(param: Variable): string[] {
        if (isPureSampler(param.type)) return [];
        const type = this.types.value(param.type);
        const name = this.unique(`p_${param.name || "unnamed"}`);
        if (param.direction !== "in") {
            this.frame.names.set(param, `(*${name})`);
            return [`${name}: ptr<function, ${type}>`];
        }
        if (param.written) {
            const copy = this.unique(`v_${param.name}`);
            this.push(`var ${copy} = ${name};`);
            this.frame.names.set(param, copy);
        } else this.frame.names.set(param, name);
        return [`${name}: ${type}`];
    }

    // ---- statements; each answers whether control never gets past it

    private statement(statement: Statement): boolean {
        switch (statement.kind) {
            case "block": return statement.body.some(inner => this.statement(inner));
            case "declare": this.declare(statement.variable, statement.init); return false;
            case "expression": this.effect(statement.expr); return false;
            case "if": return this.ifStatement(statement.condition, statement.then, statement.otherwise);
            case "loop": this.loop(statement); return false;
            case "switch": this.switchStatement(this.expr(statement.value), scalarOf(statement.value.type)!, statement.cases); return false;
            case "return":
                this.push(statement.value ? `return ${this.expr(statement.value)};` : "return;");
                return true;
            case "discard": this.push("discard;"); return false;
            default: this.push(`${statement.kind};`); return true;
        }
    }

    private declare(variable: Variable, init: Expr | null): void {
        const value = init ? this.expr(init) : null;
        if (variable.constant && isNumeric(variable.type)) return;
        const name = this.unique(`v_${variable.name}`);
        this.frame.names.set(variable, name);
        if (value !== null && !variable.written) this.push(`let ${name} = ${value};`);
        else this.push(`var ${name}: ${this.types.value(variable.type)}${value === null ? "" : ` = ${value}`};`);
    }

    private ifStatement(condition: Expr, then: Statement, otherwise: Statement | null): boolean {
        this.push(`if (${this.expr(condition)}) {`);
        const thenEnds = this.nested(() => this.statement(then));
        let otherwiseEnds = false;
        if (otherwise) {
            this.push("} else {");
            otherwiseEnds = this.nested(() => this.statement(otherwise));
        }
        this.push("}");
        return thenEnds && otherwiseEnds;
    }

    private loop({ init, condition, step, body, testFirst }: Extract<Statement, { kind: "loop" }>): void {
        for (const statement of init) this.statement(statement);
        this.push("loop {");
        this.nested(() => {
            if (testFirst && condition) this.push(`if (!${this.expr(condition)}) { break; }`);
            this.statement(body);
            if (!step && (testFirst || !condition)) return;
            this.push("continuing {");
            this.nested(() => {
                if (step) this.effect(step);
                if (!testFirst && condition) this.push(`break if !${this.expr(condition)};`);
            });
            this.push("}");
        });
        this.push("}");
    }

    /** WGSL cases do not fall through, so a case that does gets the statements it falls into. */
    private switchStatement(value: string, scalar: ScalarName, cases: readonly SwitchCase[]): void {
        this.push(`switch ${value} {`);
        this.nested(() => {
            cases.forEach(({ labels }, i) => {
                const selectors = labels.map(label => label === null ? "default" : this.scalarText(label, scalar));
                this.push(`case ${selectors.join(", ")}: {`);
                this.nested(() => {
                    for (let at = i; at < cases.length; at++) if (this.caseBody(cases[at].body)) break;
                });
                this.push("}");
            });
            if (!cases.some(({ labels }) => labels.includes(null))) this.push("default: {}");
        });
        this.push("}");
    }

    private caseBody(body: readonly Statement[]): boolean {
        for (const statement of body) {
            if (statement.kind === "break") return true;
            if (this.statement(statement)) return true;
        }
        return false;
    }

    // ---- effects

    private hasEffects(expr: Expr): boolean {
        let known = this.effectMemo.get(expr);
        if (known === undefined) {
            known = expr.op === "assign" || expr.op === "step" || expr.op === "builtin" && expr.name === "modf"
                || expr.op === "call" && this.isImpure(expr.callee) || operands(expr).some(operand => this.hasEffects(operand));
            this.effectMemo.set(expr, known);
        }
        return known;
    }

    /** Writes something of the caller's or of the module, or discards. */
    private isImpure(symbol: FunctionSymbol): boolean {
        const fn = this.bodyOf(symbol);
        let known = this.impureMemo.get(fn);
        if (known === undefined) {
            this.impureMemo.set(fn, true);
            known = fn.params.some(param => param.direction !== "in") || this.statementIsImpure(fn.body!);
            this.impureMemo.set(fn, known);
        }
        return known;
    }

    private statementIsImpure(statement: Statement): boolean {
        const each = (list: readonly Statement[]): boolean => list.some(inner => this.statementIsImpure(inner));
        const test = (expr: Expr | null): boolean => expr !== null && this.reachesOutside(expr);
        switch (statement.kind) {
            case "block": return each(statement.body);
            case "declare": return test(statement.init);
            case "expression": return test(statement.expr);
            case "if": return test(statement.condition) || each(statement.otherwise ? [statement.then, statement.otherwise] : [statement.then]);
            case "loop": return test(statement.condition) || test(statement.step) || each([...statement.init, statement.body]);
            case "switch": return test(statement.value) || statement.cases.some(({ body }) => each(body));
            case "return": return test(statement.value);
            default: return statement.kind === "discard";
        }
    }

    private reachesOutside(expr: Expr): boolean {
        if (expr.op === "assign" || expr.op === "step" || expr.op === "builtin" && expr.name === "modf") {
            const { storage } = rootVariable(expr.op === "builtin" ? expr.args[1] : expr.target);
            if (storage !== "local" && storage !== "param") return true;
        }
        if (expr.op === "call" && this.isImpure(expr.callee)) return true;
        return operands(expr).some(operand => this.reachesOutside(operand));
    }

    /** Evaluates an expression for what it does. */
    private effect(expr: Expr): void {
        if (!this.hasEffects(expr)) return;
        switch (expr.op) {
            case "assign": this.assign(expr, false); return;
            case "step": this.step(expr, false); return;
            case "comma":
                this.effect(expr.first);
                this.effect(expr.second);
                return;
            case "call": {
                const call = this.call(expr);
                if (call.endsWith(")")) this.push(`${call};`);
                return;
            }
            default: {
                const value = this.expr(expr);
                if (!isSimple(value)) this.push(`_ = ${value};`);
            }
        }
    }

    // ---- expressions

    private sequence(list: readonly Expr[]): string[] {
        let last = list.length - 1;
        while (last >= 0 && !this.hasEffects(list[last])) last--;
        return list.map((expr, i) => {
            const value = this.expr(expr);
            return i < last && expr.op !== "const" ? this.temporary(value) : value;
        });
    }

    private expr(expr: Expr): string {
        switch (expr.op) {
            case "const": return this.constantText(expr.type, expr.value);
            case "var": case "field": case "index": return this.access(expr);
            case "swizzle": {
                const base = this.expr(expr.base);
                if (expr.base.type.kind === "scalar") {
                    return expr.components.length === 1 ? base : `${this.types.value(expr.type)}(${base})`;
                }
                return `${base}.${swizzleText(expr.components)}`;
            }
            case "unary": {
                const operand = this.expr(expr.operand);
                return expr.type.kind === "matrix" ? `(${operand} * -1.0f)` : `(${expr.operator}${operand})`;
            }
            case "binary": {
                const [left, right] = this.sequence([expr.left, expr.right]);
                return this.operate(expr.operator, expr.left.type, left, expr.right.type, right);
            }
            case "logical": return this.logical(expr.operator, expr.left, expr.right);
            case "conditional": return this.conditional(expr.condition, expr.yes, expr.no);
            case "assign": return this.assign(expr, true);
            case "step": return this.step(expr, true);
            case "comma":
                this.effect(expr.first);
                return this.expr(expr.second);
            case "call": return this.call(expr);
            case "builtin": return expr.texture ? this.texture(expr) : this.builtin(expr);
            case "construct": return this.construct(expr);
            case "convert": return `${this.types.value(expr.type)}(${this.expr(expr.operand)})`;
        }
    }

    private scalarText(value: number, scalar: ScalarName): string {
        switch (scalar) {
            case "bool": return value ? "true" : "false";
            case "uint": return `${value}u`;
            case "int": return value === -0x80000000 ? "i32(-2147483648)" : `${value}i`;
            case "float":
                if (Number.isFinite(value)) return floatText(value);
                this.helpers.floatFromBits();
                return `bsFloat(${Number.isNaN(value) ? "0x7fc00000" : value > 0 ? "0x7f800000" : "0xff800000"}u)`;
        }
    }

    private constantText(type: GlslType, value: readonly number[]): string {
        if (type.kind === "array" || type.kind === "struct") {
            const parts = type.kind === "struct" ? type.fields.map(field => field.type)
                : Array.from({ length: type.length ?? 0 }, () => type.element);
            let at = 0;
            const texts = parts.map(part => this.constantText(part, value.slice(at, at += componentCount(part))));
            return `${this.types.value(type)}(${texts.join(", ")})`;
        }
        const texts = value.map(component => this.scalarText(component, scalarOf(type)!));
        if (type.kind === "scalar") return texts[0];
        const uniform = type.kind === "vector" && texts.every(text => text === texts[0]);
        return `${this.types.value(type)}(${(uniform ? texts.slice(0, 1) : texts).join(", ")})`;
    }

    /** Reading a variable, a member or an element. */
    private access(expr: Expr): string {
        const place = this.uniformPlace(expr);
        if (place) return this.load(place);
        if (expr.op === "var") return this.variable(expr.variable);
        if (expr.op === "field") return `${this.expr(expr.base)}.m_${(expr.base.type as StructType).fields[expr.field].name}`;
        if (expr.op !== "index") return this.expr(expr);
        const [base, index] = this.sequence([expr.base, expr.index]);
        return `${base}[${index}]`;
    }

    private variable(variable: Variable): string {
        const local = this.frame.names.get(variable);
        if (local) return local;
        if (containsSampler(variable.type)) throw new GlslError(variable.line, `sampler "${variable.name}" is used as a value`);
        if (!variable.constant) return this.global(variable);
        let name = this.constantNames.get(variable);
        if (!name) {
            name = this.unique(`c_${variable.name}`);
            this.constantNames.set(variable, name);
            this.constants.push(`const ${name} = ${this.constantText(variable.type, variable.constant)};`);
        }
        return name;
    }

    private uniformPlace(expr: Expr): UniformPlace | null {
        if (expr.op === "var") {
            const { variable } = expr;
            if (variable.storage !== "uniform") return null;
            if (variable.block) {
                if (variable.type.kind === "array") return null;
                return { path: this.shared.useBlock(variable, null, this.stage), type: variable.type, rowMajor: false, element: false };
            }
            this.shared.useUniform(variable, this.stage);
            return { path: `bsU.m_${variable.name}`, type: variable.type, rowMajor: false, element: false };
        }
        if (expr.op === "field") {
            const base = this.uniformPlace(expr.base);
            return base && placeField(base, expr.field);
        }
        if (expr.op !== "index") return null;
        if (expr.base.op === "var" && expr.base.variable.block && expr.base.variable.storage === "uniform") {
            if (expr.index.op !== "const") throw new GlslError(expr.line, "an array of uniform blocks needs a constant index");
            const path = this.shared.useBlock(expr.base.variable, expr.index.value[0], this.stage);
            return { path, type: expr.type, rowMajor: false, element: false };
        }
        const base = this.uniformPlace(expr.base);
        if (!base) return null;
        const index = this.expr(expr.index);
        return placeIndex(base, base.type.kind === "matrix" ? this.repeatable(index) : index);
    }

    private load(place: UniformPlace): string {
        const { type, path } = place;
        if (type.kind !== "array" && type.kind !== "struct") return loadPlace(place, this.types);
        if (this.types.isPlain(type, place.rowMajor)) return path;
        const value = this.types.value(type);
        if (type.kind === "struct") {
            const fields = type.fields.map((_, i) => i).filter(i => !isPureSampler(type.fields[i].type));
            return `${value}(${fields.map(i => this.load(placeField(place, i))).join(", ")})`;
        }
        const count = type.length ?? 0;
        if (count <= 8) return `${value}(${Array.from({ length: count }, (_, i) => this.load(placeIndex(place, `${i}`))).join(", ")})`;
        const copy = `t${this.temporaries++}`;
        const i = `t${this.temporaries++}`;
        this.push(`var ${copy}: ${value};`);
        this.push(`for (var ${i} = 0i; ${i} < ${count}i; ${i}++) {`);
        this.nested(() => this.push(`${copy}[${i}] = ${this.load(placeIndex(place, i))};`));
        this.push("}");
        return copy;
    }

    private operate(operator: BinaryOperator, leftType: GlslType, left: string, rightType: GlslType, right: string): string {
        if (operator === "==" || operator === "!=") {
            const equal = this.helpers.equality(leftType, left, right, this.types.value(leftType).replace(/\W+/g, "_"));
            return operator === "==" ? equal : leftType.kind === "scalar" ? `(${left} != ${right})` : `!${equal}`;
        }
        if (leftType.kind === "matrix" || rightType.kind === "matrix") return this.matrixOperate(operator, leftType, left, rightType, right);
        if (operator === "<<" || operator === ">>") {
            // The count is unsigned and has the shape of the left side.
            const count = scalarOf(rightType) === "uint" ? right : rightType.kind === "vector" ? `vec${rightType.size}u(${right})` : `u32(${right})`;
            return `(${left} ${operator} ${leftType.kind === "vector" && rightType.kind === "scalar" ? `vec${leftType.size}u(${count})` : count})`;
        }
        if (operator === "&" || operator === "|" || operator === "^") {
            return `(${this.fit(left, leftType, rightType)} ${operator} ${this.fit(right, rightType, leftType)})`;
        }
        return `(${left} ${operator} ${right})`;
    }

    private matrixOperate(operator: BinaryOperator, leftType: GlslType, left: string, rightType: GlslType, right: string): string {
        const matrix = (leftType.kind === "matrix" ? leftType : rightType) as MatrixType;
        if (operator === "*") return `(${left} * ${right})`;
        const fill = (type: GlslType, text: string): string =>
            type.kind === "scalar" ? `${this.helpers.fillMatrix(matrix)}(${text})` : text;
        const [a, b] = [fill(leftType, left), fill(rightType, right)];
        return operator === "/" ? `${this.helpers.matrixEach(matrix, "/")}(${a}, ${b})` : `(${a} ${operator} ${b})`;
    }

    /** Repeats a scalar to the shape of `like`. */
    private fit(value: string, type: GlslType, like: GlslType): string {
        if (type.kind !== "scalar" || like.kind !== "vector") return value;
        return `${this.types.value(vectorType(type.scalar, like.size))}(${value})`;
    }

    private logical(operator: "&&" | "||" | "^^", left: Expr, right: Expr): string {
        if (operator === "^^") {
            const [a, b] = this.sequence([left, right]);
            return `(${a} != ${b})`;
        }
        if (!this.hasEffects(right)) return `(${this.expr(left)} ${operator} ${this.expr(right)})`;
        const result = `t${this.temporaries++}`;
        this.push(`var ${result} = ${this.expr(left)};`);
        this.push(`if (${operator === "&&" ? "" : "!"}${result}) {`);
        this.nested(() => this.push(`${result} = ${this.expr(right)};`));
        this.push("}");
        return result;
    }

    private conditional(condition: Expr, yes: Expr, no: Expr): string {
        const { type } = yes;
        const selectable = type.kind === "scalar" || type.kind === "vector";
        if (selectable && !this.hasEffects(yes) && !this.hasEffects(no)) {
            const [test, a, b] = this.sequence([condition, yes, no]);
            return `select(${b}, ${a}, ${test})`;
        }
        const result = `t${this.temporaries++}`;
        const test = this.expr(condition);
        this.push(`var ${result}: ${this.types.value(type)};`);
        this.push(`if (${test}) {`);
        this.nested(() => this.push(`${result} = ${this.expr(yes)};`));
        this.push("} else {");
        this.nested(() => this.push(`${result} = ${this.expr(no)};`));
        this.push("}");
        return result;
    }

    // ---- assignment

    /** `pinned`: later statements may change what an index depends on. */
    private place(expr: Expr, pinned: boolean): Place {
        const { type } = expr;
        if (expr.op === "var") return { ref: this.variable(expr.variable), swizzle: null, type };
        if (expr.op === "field") {
            const base = this.place(expr.base, pinned);
            return { ref: `${base.ref}.m_${(expr.base.type as StructType).fields[expr.field].name}`, swizzle: null, type };
        }
        if (expr.op === "swizzle") {
            const base = this.place(expr.base, pinned);
            if (expr.base.type.kind === "scalar") return base;
            const swizzle = base.swizzle ? expr.components.map(at => base.swizzle![at]) : expr.components;
            return { ref: base.ref, swizzle, type };
        }
        if (expr.op !== "index") throw new GlslError(expr.line, "the left side cannot be assigned");
        const base = this.place(expr.base, pinned || this.hasEffects(expr.index));
        if (base.swizzle) {
            if (expr.index.op !== "const") throw new GlslError(expr.line, "an assigned swizzle needs a constant index");
            return { ref: base.ref, swizzle: [base.swizzle[expr.index.value[0]]], type };
        }
        const index = this.expr(expr.index);
        const keep = expr.index.op !== "const" && (pinned || !isSimple(index));
        return { ref: `${base.ref}[${keep ? this.temporary(index) : index}]`, swizzle: null, type };
    }

    private read({ ref, swizzle }: Place): string {
        return swizzle ? `${ref}.${swizzleText(swizzle)}` : ref;
    }

    private write({ ref, swizzle }: Place, value: string): void {
        if (!swizzle) this.push(`${ref} = ${value};`);
        else if (swizzle.length === 1) this.push(`${ref}.${LETTERS[swizzle[0]]} = ${value};`);
        else {
            // WGSL assigns one component or the whole vector.
            const source = this.temporary(value);
            swizzle.forEach((at, i) => this.push(`${ref}.${LETTERS[at]} = ${source}.${LETTERS[i]};`));
        }
    }

    private assign({ target, operator, value }: AssignExpr, wanted: boolean): string {
        const place = this.place(target, this.hasEffects(value));
        let result = this.expr(value);
        if (operator) result = this.operate(operator, target.type, this.read(place), value.type, result);
        if (wanted) result = this.temporary(result);
        this.write(place, result);
        return result;
    }

    private step({ target, delta, prefix, type }: StepExpr, wanted: boolean): string {
        const place = this.place(target, false);
        const scalar = scalarOf(type)!;
        const before = wanted ? this.temporary(this.read(place)) : this.read(place);
        let after = this.operate(delta > 0 ? "+" : "-", type, before, vectorType(scalar, 1), this.scalarText(1, scalar));
        if (wanted && prefix) after = this.temporary(after);
        this.write(place, after);
        return prefix ? after : before;
    }

    // ---- calls

    private call({ callee, args, type }: CallExpr): string {
        const fn = this.bodyOf(callee);
        const samplers = new Map<Variable, SamplerPath>();
        fn.params.forEach((param, i) => {
            if (!containsSampler(param.type)) return;
            const path = this.samplerPath(args[i]);
            if (!path || path.index !== null) throw new GlslError(args[i].line, "a sampler argument needs a constant index");
            samplers.set(param, path);
        });
        const name = this.instance(fn, samplers);
        const inputs = args.filter((_, i) => fn.params[i].direction === "in" && !isPureSampler(fn.params[i].type));
        const values = this.sequence(inputs);
        const copies: (() => void)[] = [];
        const borrowed = new Set<string>();
        const passed: string[] = [];
        fn.params.forEach((param, i) => {
            if (isPureSampler(param.type)) return;
            if (param.direction === "in") { passed.push(values.shift()!); return; }
            passed.push(this.outArgument(args[i], param, borrowed, copies));
        });
        const text = `${name}(${passed.join(", ")})`;
        if (!copies.length && !borrowed.size) return text;
        let result = "";
        if (type === VOID) this.push(`${text};`);
        else result = this.temporary(text);
        for (const copy of copies) copy();
        return result;
    }

    /** A plain local is lent by pointer; anything else goes through a copy in and a copy out. */
    private outArgument(arg: Expr, param: Variable, borrowed: Set<string>, copies: (() => void)[]): string {
        const local = arg.op === "var" && sameType(arg.type, param.type) ? this.frame.names.get(arg.variable) : undefined;
        if (local && !borrowed.has(local)) {
            borrowed.add(local);
            return local.startsWith("(*") ? local.slice(2, -1) : `&${local}`;
        }
        const place = this.place(arg, true);
        const copy = `t${this.temporaries++}`;
        const start = param.direction === "inout" ? ` = ${this.read(place)}` : "";
        this.push(`var ${copy}: ${this.types.value(param.type)}${start};`);
        copies.push(() => this.write(place, sameType(arg.type, param.type) ? copy : `${this.types.value(arg.type)}(${copy})`));
        return `&${copy}`;
    }

    private construct({ args, type }: ConstructExpr): string {
        const name = this.types.value(type);
        if (type.kind === "array" || type.kind === "struct") return `${name}(${this.sequence(args).join(", ")})`;
        const scalar = scalarOf(type)!;
        const values = this.sequence(args);
        const cast = (value: string, from: GlslType): string => scalarOf(from) === scalar ? value
            : `${this.types.value(vectorType(scalar, from.kind === "vector" ? from.size : 1))}(${value})`;
        const [first] = args;
        if (type.kind === "matrix") return this.constructMatrix(type, args, values, cast);
        if (type.kind === "scalar") {
            const value = first.type.kind === "matrix" ? `${values[0]}[0].x` : first.type.kind === "vector" ? `${values[0]}.x` : values[0];
            return cast(value, vectorType(scalarOf(first.type)!, 1));
        }
        if (args.length === 1 && first.type.kind === "scalar") return `${name}(${cast(values[0], first.type)})`;
        const parts: string[] = [];
        let room = (type as { size: number }).size;
        args.forEach((arg, i) => {
            for (const [value, partType] of this.vectorsOf(values[i], arg.type)) {
                const size = componentCount(partType);
                if (room <= 0) return;
                const taken = size <= room ? value : `${value}.${LETTERS.slice(0, room)}`;
                parts.push(cast(taken, vectorType(scalarOf(partType)!, Math.min(size, room))));
                room -= size;
            }
        });
        return parts.length === 1 ? parts[0] : `${name}(${parts.join(", ")})`;
    }

    /** A matrix as its columns, anything else as itself. */
    private vectorsOf(value: string, type: GlslType): (readonly [string, GlslType])[] {
        if (type.kind !== "matrix") return [[value, type]];
        const matrix = this.repeatable(value);
        return Array.from({ length: type.cols }, (_, i) => [`${matrix}[${i}]`, vectorType("float", type.rows)] as const);
    }

    private constructMatrix(
        type: MatrixType, args: readonly Expr[], values: readonly string[], cast: (value: string, from: GlslType) => string,
    ): string {
        const { cols, rows } = type;
        const name = this.types.value(type);
        const [first] = args;
        const column = Array.from({ length: cols }, (_, i) => i);
        const row = Array.from({ length: rows }, (_, i) => i);
        if (args.length === 1 && first.type.kind === "scalar") {
            const value = this.repeatable(cast(values[0], first.type));
            return `${name}(${column.flatMap(c => row.map(r => c === r ? value : "0.0f")).join(", ")})`;
        }
        if (args.length === 1 && first.type.kind === "matrix") {
            const source = first.type;
            const value = this.repeatable(values[0]);
            const columns = column.map(c => {
                const unit = (r: number): string => c === r ? "1.0f" : "0.0f";
                if (c >= source.cols) return `vec${rows}f(${row.map(unit).join(", ")})`;
                if (source.rows >= rows) return source.rows === rows ? `${value}[${c}]` : `${value}[${c}].${LETTERS.slice(0, rows)}`;
                return `vec${rows}f(${[`${value}[${c}]`, ...row.slice(source.rows).map(unit)].join(", ")})`;
            });
            return `${name}(${columns.join(", ")})`;
        }
        if (args.every(arg => arg.type.kind === "scalar") || args.length === cols && args.every(arg => arg.type.kind === "vector" && arg.type.size === rows)) {
            return `${name}(${args.map((arg, i) => cast(values[i], arg.type)).join(", ")})`;
        }
        const components = args.flatMap((arg, i) => this.vectorsOf(values[i], arg.type).flatMap(([value, partType]) => {
            const single = vectorType(scalarOf(partType)!, 1);
            if (partType.kind === "scalar") return [cast(value, single)];
            const vector = this.repeatable(value);
            return Array.from({ length: componentCount(partType) }, (_, at) => cast(`${vector}.${LETTERS[at]}`, single));
        }));
        return `${name}(${components.slice(0, cols * rows).join(", ")})`;
    }

    // ---- built-in functions

    private builtin(expr: BuiltinExpr): string {
        const { name, type, args } = expr;
        if (name === "modf") return this.modf(expr);
        const values = this.sequence(args);
        const [a, b, c] = values;
        const shape = args.reduce<GlslType>((widest, arg) => arg.type.kind === "vector" ? arg.type : widest, FLOAT);
        const fitted = values.map((value, i) => this.fit(value, args[i].type, shape));
        const plain = (target: string): string => `${target}(${fitted.join(", ")})`;
        const isScalar = args[0]?.type.kind === "scalar";
        switch (name) {
            case "atan": return `${args.length === 2 ? "atan2" : "atan"}(${values.join(", ")})`;
            case "inversesqrt": return `inverseSqrt(${a})`;
            case "roundEven": return `round(${a})`;
            case "mod": return plain(this.helpers.mod(shape));
            case "smoothstep": return plain(this.helpers.smoothstep(shape));
            case "min": case "max": case "step": return plain(name);
            case "clamp": {
                const [low, high] = [args[1], args[2]];
                // WGSL refuses constant bounds in the wrong order; GLSL leaves the result open.
                const ordered = low.op !== "const" || high.op !== "const" || low.value.every((value, i) => value <= high.value[i]);
                return ordered ? plain(name) : `min(max(${fitted[0]}, ${fitted[1]}), ${fitted[2]})`;
            }
            case "mix": return scalarOf(args[2].type) === "bool" ? `select(${a}, ${b}, ${c})` : `mix(${values.join(", ")})`;
            case "isnan": return `${this.helpers.floatClass(shape, ">")}(${a})`;
            case "isinf": return `${this.helpers.floatClass(shape, "==")}(${a})`;
            case "floatBitsToInt": case "floatBitsToUint": case "intBitsToFloat": case "uintBitsToFloat":
                return `bitcast<${this.types.value(type)}>(${a})`;
            case "dot": return isScalar ? `(${a} * ${b})` : `dot(${a}, ${b})`;
            case "normalize": return isScalar ? `sign(${a})` : `normalize(${a})`;
            case "faceforward": case "reflect": case "refract": {
                const target = name === "faceforward" ? "faceForward" : name;
                if (!isScalar) return `${target}(${values.join(", ")})`;
                const wide = values.map((value, i) => name === "refract" && i === 2 ? value : `vec2f(${value}, 0.0f)`);
                return `${target}(${wide.join(", ")}).x`;
            }
            case "matrixCompMult": return `${this.helpers.matrixEach(type as MatrixType, "*")}(${a}, ${b})`;
            case "outerProduct": return `${this.helpers.outerProduct(type as MatrixType)}(${a}, ${b})`;
            case "inverse": return `${this.helpers.inverse(type as MatrixType)}(${a})`;
            case "lessThan": return `(${a} < ${b})`;
            case "lessThanEqual": return `(${a} <= ${b})`;
            case "greaterThan": return `(${a} > ${b})`;
            case "greaterThanEqual": return `(${a} >= ${b})`;
            case "equal": return `(${a} == ${b})`;
            case "notEqual": return `(${a} != ${b})`;
            case "not": return `(!${a})`;
            case "dFdx": return `dpdx(${a})`;
            // Rows count upwards in GL and downwards in WebGPU.
            case "dFdy": return `(dpdy(${a}) * -${this.yFlip()})`;
            case "noise1": case "noise2": case "noise3": case "noise4": return `${this.types.value(type)}()`;
            default: return `${name}(${values.join(", ")})`;
        }
    }

    /** 1 for the default framebuffer, which is kept top row first, -1 for one that is read as a texture. */
    yFlip(): string {
        return this.override("bsYFlip", "override bsYFlip: f32 = 1.0f;");
    }

    private modf({ args }: BuiltinExpr): string {
        const place = this.place(args[1], this.hasEffects(args[0]));
        const value = this.repeatable(this.expr(args[0]));
        const whole = this.temporary(`trunc(${value})`);
        this.write(place, whole);
        return `(${value} - ${whole})`;
    }

    // ---- textures

    private samplerPath(expr: Expr): (SamplerPath & { index: Expr | null }) | null {
        if (expr.op === "var") {
            const bound = this.frame.samplers.get(expr.variable);
            return bound ? { ...bound, index: null } : { name: expr.variable.name, type: expr.variable.type, index: null };
        }
        if (expr.op !== "field" && expr.op !== "index") return null;
        const base = this.samplerPath(expr.base);
        if (!base || base.index) return null;
        if (expr.op === "field") return { name: `${base.name}.${(expr.base.type as StructType).fields[expr.field].name}`, type: expr.type, index: null };
        if (expr.index.op === "const") return { name: `${base.name}[${expr.index.value[0]}]`, type: expr.type, index: null };
        return { name: base.name, type: base.type, index: expr.index };
    }

    private texture({ args, texture, type, line }: BuiltinExpr): string {
        const operation = texture!;
        const path = this.samplerPath(args[0]);
        if (!path) throw new GlslError(line, "the sampler of a texture function must be a uniform");
        const sampler = args[0].type as SamplerType;
        const rest = args.slice(1);
        let offset: readonly number[] | null = null;
        if (operation.offset) {
            const [constant] = rest.splice(rest.length - (operation.mode === "bias" ? 2 : 1), 1);
            offset = constant.op === "const" ? constant.value : null;
        }
        const suffix = `${operation.mode}${operation.projective ? "Proj" : ""}${operation.widened && sampler.shadow ? "Wide" : ""}`
            + `${rest.length ? componentCount(rest[0].type) : ""}${offset ? `_${offset.join("_").replace(/-/g, "m")}` : ""}`;
        const helper = (name: string): string => {
            const slot = this.shared.useSampler(name, sampler, this.stage, line);
            return this.helpers.add(`bsTexture${slot}_${suffix}`, () =>
                new TextureFunction(this, slot, sampler, operation, rest.map(arg => arg.type), offset, this.stage)
                    .text(`bsTexture${slot}_${suffix}`, this.types.value(type)));
        };
        if (!path.index) return `${helper(path.name)}(${this.sequence(rest).join(", ")})`;
        const [index, ...values] = this.sequence([path.index, ...rest]);
        const names = Array.from({ length: (path.type as ArrayType).length ?? 0 }, (_, i) => helper(`${path.name}[${i}]`));
        const dispatcher = this.helpers.add(`bsTextureOf_${names[0]}`, () => {
            const params = rest.map((arg, i) => `a${i}: ${this.types.value(arg.type)}`);
            const passed = rest.map((_, i) => `a${i}`).join(", ");
            const cases = names.map((name, i) => `        ${i + 1 < names.length ? `case ${i}i` : "default"}: { return ${name}(${passed}); }`);
            return `fn bsTextureOf_${names[0]}(${["i: i32", ...params].join(", ")}) -> ${this.types.value(type)} {\n`
                + `    switch i {\n${cases.join("\n")}\n    }\n}`;
        });
        return `${dispatcher}(${[scalarOf(path.index.type) === "int" ? index : `i32(${index})`, ...values].join(", ")})`;
    }
}

function operands(expr: Expr): readonly Expr[] {
    switch (expr.op) {
        case "const": case "var": return [];
        case "field": case "swizzle": return [expr.base];
        case "index": return [expr.base, expr.index];
        case "unary": case "convert": return [expr.operand];
        case "binary": case "logical": return [expr.left, expr.right];
        case "conditional": return [expr.condition, expr.yes, expr.no];
        case "assign": return [expr.target, expr.value];
        case "step": return [expr.target];
        case "comma": return [expr.first, expr.second];
        case "call": case "builtin": case "construct": return expr.args;
    }
}

function rootVariable(expr: Expr): Variable {
    if (expr.op === "var") return expr.variable;
    if (expr.op === "field" || expr.op === "swizzle" || expr.op === "index") return rootVariable(expr.base);
    throw new GlslError(expr.line, "the left side cannot be assigned");
}

/** Resource type of a sampler's texture; 1D and rectangle textures are stored as 2D ones. */
export function textureType({ dim, scalar, shadow }: SamplerType): string {
    const shape = dim === "3d" ? "3d" : dim === "cube" ? "cube" : dim.endsWith("array") ? "2d_array" : "2d";
    return shadow ? `texture_depth_${shape}` : `texture_${shape}<${{ float: "f32", int: "i32", uint: "u32" }[scalar]}>`;
}

/** One texture function of one sampler: coordinate rules, then border, LOD bias and swizzle of its state. */
class TextureFunction {
    private readonly texture: string;
    private readonly sampler: string;
    private readonly flags: string;
    private readonly lines: string[] = [];
    private readonly arrayed: boolean;
    private readonly dims: 2 | 3;

    constructor(
        private readonly emitter: StageEmitter, private readonly slot: number, private readonly type: SamplerType,
        private readonly operation: NonNullable<BuiltinExpr["texture"]>, private readonly params: readonly GlslType[],
        private readonly offset: readonly number[] | null, private readonly stage: ShaderStage,
    ) {
        this.texture = `bsT${slot}`;
        this.sampler = `bsS${slot}`;
        this.flags = `bsTex${slot}`;
        this.arrayed = type.dim.endsWith("array");
        this.dims = type.dim === "3d" || type.dim === "cube" ? 3 : 2;
    }

    text(name: string, returns: string): string {
        const { mode } = this.operation;
        const names = ["p", ...(mode === "level" || mode === "bias" ? ["lod"] : mode === "gradient" ? ["dx", "dy"] : mode === "fetch" ? ["level"] : [])];
        if (mode === "size") names[0] = "level";
        const params = this.params.map((type, i) => `${names[i]}: ${this.emitter.types.value(type)}`);
        const result = mode === "size" ? this.size() : mode === "fetch" ? this.fetch() : this.type.shadow ? this.compare() : this.sample();
        return [`fn ${name}(${params.join(", ")}) -> ${returns} {`, ...this.lines.map(line => `    ${line}`), `    return ${result};`, "}"].join("\n");
    }

    private flag(bits: number): string {
        this.emitter.override(this.flags, `override ${this.flags}: u32 = 0u;`);
        return `(${this.flags} & ${bits}u) != 0u`;
    }

    private driver(component: string): string {
        this.emitter.usesDriver = true;
        return `bsD.${component}`;
    }

    private get offsetText(): string {
        const { offset } = this;
        if (!offset) return "";
        const parts = this.type.dim.startsWith("1d") ? [...offset, 0] : offset;
        return `vec${this.dims}i(${parts.map(part => `${part}i`).join(", ")})`;
    }

    private swizzled(color: string): string {
        if (this.type.scalar !== "float") return color;
        this.lines.push(`if (${this.flag(TEXTURE_FLAG.swizzle)}) { return ${this.emitter.helpers.swizzle()}(${color}, ${this.flags}); }`);
        return color;
    }

    private size(): string {
        const level = this.params.length ? ", level" : "";
        const extent = `textureDimensions(${this.texture}${level})`;
        const layers = `i32(textureNumLayers(${this.texture}))`;
        switch (this.type.dim) {
            case "1d": return `i32(${extent}.x)`;
            case "3d": return `vec3i(${extent})`;
            case "1d-array": return `vec2i(i32(${extent}.x), ${layers})`;
            case "2d-array": return `vec3i(vec2i(${extent}), ${layers})`;
            default: return `vec2i(${extent})`;
        }
    }

    private fetch(): string {
        const { dim } = this.type;
        const at = dim === "1d" ? "vec2i(p, 0i)" : dim === "1d-array" ? "vec2i(p.x, 0i)" : dim === "2d-array" ? "p.xy" : "p";
        const layer = dim === "1d-array" ? ", p.y" : dim === "2d-array" ? ", p.z" : "";
        const offset = this.offset ? ` + ${this.offsetText}` : "";
        this.lines.push(`let c = textureLoad(${this.texture}, ${at}${offset}${layer}, ${dim === "rect" ? "0i" : "level"});`);
        return this.swizzled("c");
    }

    /** Declares `uv`, and `layer` for an array; answers the reference value of a shadow lookup. */
    private coordinates(): string {
        const { dim, shadow } = this.type;
        const [coordinate] = this.params;
        const count = componentCount(coordinate);
        const divisor = this.operation.projective ? ` / p.${LETTERS[count - 1]}` : "";
        const spatial = coordinateSize(this.type) - (this.arrayed ? 1 : 0);
        const base = count === 1 ? "p" : count === spatial ? "p" : `p.${LETTERS.slice(0, spatial)}`;
        const scaled = `${base}${divisor}`;
        if (dim === "rect") this.lines.push(`let uv = ${scaled} / vec2f(textureDimensions(${this.texture}));`);
        else this.lines.push(`let uv = ${spatial === 1 ? `vec2f(${scaled}, 0.5f)` : scaled};`);
        if (this.arrayed) this.lines.push(`let layer = i32(floor(p.${LETTERS[spatial]} + 0.5f));`);
        if (!shadow) return "";
        const reference = this.operation.projective ? "p.z / p.w" : `p.${LETTERS[Math.max(2, coordinateSize(this.type))]}`;
        return `clamp(${reference}, 0.0f, 1.0f)`;
    }

    private call(name: string, ...extra: string[]): string {
        const args = [this.texture, this.sampler, "uv", ...(this.arrayed ? ["layer"] : []), ...extra];
        if (this.offset) args.push(this.offsetText);
        return `${name}(${args.join(", ")})`;
    }

    private gradient(name: string): string {
        if (this.type.dim.startsWith("1d")) return `vec2f(${name}, 0.0f)`;
        return this.type.dim === "rect" ? `${name} / vec2f(textureDimensions(${this.texture}))` : name;
    }

    private get implicit(): boolean {
        const { mode } = this.operation;
        return this.stage === "fragment" && (mode === "implicit" || mode === "bias");
    }

    private sample(): string {
        const { mode } = this.operation;
        if (this.type.scalar !== "float") {
            throw new GlslError(0, `${this.type.name}: only texelFetch and textureSize read an integer texture so far`);
        }
        this.coordinates();
        const bias = this.driver(`tex[${this.slot * 2 + 1}].x`);
        if (this.implicit) {
            const plain = mode === "bias" ? this.call("textureSampleBias", "lod") : this.call("textureSample");
            const biased = this.call("textureSampleBias", mode === "bias" ? `lod + ${bias}` : bias);
            this.lines.push("var c: vec4f;", `if (${this.flag(TEXTURE_FLAG.lodBias)}) { c = ${biased}; } else { c = ${plain}; }`);
        } else {
            // The bias of the texture counts for a level or gradients that the shader gives as well.
            this.lines.push(`let bias = select(0.0f, ${bias}, ${this.flag(TEXTURE_FLAG.lodBias)});`);
            const call = mode === "gradient" ? this.call("textureSampleGrad", this.gradient("(dx * exp2(bias))"), this.gradient("(dy * exp2(bias))"))
                : this.call("textureSampleLevel", mode === "level" ? "lod + bias" : "bias");
            this.lines.push(`var c = ${call};`);
        }
        if (this.type.dim === "2d") {
            const uv = this.offset ? `uv + vec2f(${this.offsetText}) / vec2f(textureDimensions(${this.texture}))` : "uv";
            this.lines.push(`if (${this.flag(TEXTURE_FLAG.linearDepth)}) { c = ${this.emitter.helpers.linearDepth()}(${this.texture}, ${this.sampler}, ${uv}); }`);
        }
        this.border(weight => `c = mix(${this.driver(`tex[${this.slot * 2}]`)}, c, ${weight});`);
        return this.swizzled("c");
    }

    private compare(): string {
        const reference = this.coordinates();
        this.lines.push(`let ref_ = ${reference};`);
        // Only the base level can be compared outside implicit derivatives.
        this.lines.push(`var r = ${this.call(this.implicit ? "textureSampleCompare" : "textureSampleCompareLevel", "ref_")};`);
        this.border(weight => {
            const func = `(${this.flags} >> ${TEXTURE_FLAG.compareShift}u) & 7u`;
            const outside = `${this.emitter.helpers.compare()}(ref_, ${this.driver(`tex[${this.slot * 2}].x`)}, ${func})`;
            return `r = mix(select(0.0f, 1.0f, ${outside}), r, ${weight});`;
        });
        return this.operation.widened ? this.swizzled("vec4f(r, 0.0f, 0.0f, 1.0f)") : "r";
    }

    /** A cube has no border: filtering crosses its edges. */
    private border(apply: (weight: string) => string): void {
        const { mode } = this.operation;
        const { dim } = this.type;
        if (dim === "cube") return;
        const { borderS, borderT, borderR } = TEXTURE_FLAG;
        const axes = borderS | (dim.startsWith("1d") ? 0 : borderT) | (dim === "3d" ? borderR : 0);
        const vector = `vec${this.dims}f`;
        const footprint = this.implicit ? "fwidth(uv) * size" : mode === "gradient"
            ? `max(abs(${this.gradient("dx")}), abs(${this.gradient("dy")})) * size`
            : `${vector}(${mode === "level" ? "exp2(lod)" : "1.0f"})`;
        const weight = `${this.emitter.helpers.borderWeight(this.dims)}(uv, size, ${footprint}, ${this.flags} & ${axes | TEXTURE_FLAG.nearest}u)`;
        this.lines.push(`if (${this.flag(axes)}) {`, `    let size = ${vector}(textureDimensions(${this.texture}));`, `    ${apply(weight)}`, "}");
    }
}
