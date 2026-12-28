/** GLSL source text to tokens: comments, directives and macro expansion. */

export type TokenKind = "ident" | "number" | "op" | "eof";

export interface Token {
    readonly kind: TokenKind;
    readonly text: string;
    readonly line: number;
    /** No space before it: `#define F(x)` and `#define F (x)` differ. */
    readonly glued: boolean;
    /** Macros this token came out of: expanding one of them again would never end. */
    readonly hide: ReadonlySet<string> | null;
}

export class GlslError extends Error {
    constructor(readonly line: number, message: string) {
        super(message);
    }
}

export interface Diagnostic { readonly line: number; readonly message: string }

export type GlslProfile = "core" | "compatibility" | "es" | null;

export interface PreprocessResult {
    tokens: Token[];
    version: number;
    profile: GlslProfile;
    /** Extensions the source switched on. */
    extensions: Set<string>;
    warnings: Diagnostic[];
}

interface Macro { readonly params: readonly string[] | null; readonly body: readonly Token[] }
interface Conditional { readonly parentActive: boolean; taken: boolean; active: boolean; sawElse: boolean }

const IDENT = /[A-Za-z_]\w*/y;
const NUMBER = /(?:0[xX][0-9a-fA-F]+|(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?)(?:[uU]|[lL]?[fF])?/y;
const OPERATOR = /<<=|>>=|<<|>>|<=|>=|==|!=|&&|\|\||\^\^|\+\+|--|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|##|[-+*/%<>=!&|^~?:;,.(){}[\]#]/y;

const DEFAULT_VERSION = 110;
/** @transient(a constant table, never written) */
const VERSIONS = new Set([100, 110, 120, 130, 140, 150, 300, 330]);

const token = (
    kind: TokenKind, text: string, line: number, hide: ReadonlySet<string> | null = null, glued = false,
): Token => ({ kind, text, line, glued, hide });

/** Comments become one space; line breaks inside them and inside `\` continuations stay countable. */
function stripComments(source: string): string {
    const text = source.replace(/\r\n?/g, "\n");
    return text.replace(/\\\n|\/\/(?:[^\\\n]|\\[^])*|\/\*[^]*?(?:\*\/|$)/g, match => {
        const breaks = match.split("\n").length - 1;
        return match === "\\\n" ? "\u0001" : breaks ? ` ${"\u0001".repeat(breaks)}` : " ";
    });
}

/** Tokens of one logical line. `\u0001` counts a source line without ending the logical one. */
function tokenizeLine(text: string, firstLine: number, out: Token[]): number {
    let line = firstLine;
    let at = 0;
    let end = -1;
    while (at < text.length) {
        const code = text.charCodeAt(at);
        if (code === 1) { line++; at++; continue; }
        if (code === 32 || (code >= 9 && code <= 13)) { at++; continue; }
        let kind: TokenKind = "ident";
        let pattern = IDENT;
        if (code >= 48 && code <= 57 || code === 46) { kind = "number"; pattern = NUMBER; }
        pattern.lastIndex = at;
        let match = pattern.exec(text);
        if (!match) {
            kind = "op";
            OPERATOR.lastIndex = at;
            match = OPERATOR.exec(text);
        }
        if (!match) throw new GlslError(line, `unexpected character '${text[at]}'`);
        out.push(token(kind, match[0], line, null, at === end));
        end = at += match[0].length;
    }
    return line;
}

export function parseInteger(text: string): number {
    const digits = text.replace(/[uU]$/, "");
    return (/^0[xX]/.test(digits) ? parseInt(digits, 16) : /^0\d/.test(digits) ? parseInt(digits, 8) : Number(digits));
}

/** `#if` arithmetic: 32-bit integers, an unknown name counts as 0. */
class ConditionParser {
    private at = 0;
    constructor(private readonly tokens: readonly Token[], private readonly line: number) {}

    evaluate(): boolean {
        const value = this.binary(0);
        if (this.at < this.tokens.length) throw new GlslError(this.line, `unexpected '${this.tokens[this.at].text}' in #if`);
        return value !== 0;
    }

    private static readonly LEVELS: readonly (readonly string[])[] = [
        ["||"], ["&&"], ["|"], ["^"], ["&"], ["==", "!="], ["<", ">", "<=", ">="], ["<<", ">>"], ["+", "-"], ["*", "/", "%"],
    ];

    private binary(level: number): number {
        if (level === ConditionParser.LEVELS.length) return this.unary();
        let left = this.binary(level + 1);
        for (;;) {
            const op = this.tokens[this.at]?.text;
            if (op === undefined || !ConditionParser.LEVELS[level].includes(op)) return left;
            this.at++;
            const right = this.binary(level + 1);
            left = this.apply(op, left, right) | 0;
        }
    }

    private apply(op: string, a: number, b: number): number {
        switch (op) {
            case "||": return a || b ? 1 : 0;
            case "&&": return a && b ? 1 : 0;
            case "|": return a | b;
            case "^": return a ^ b;
            case "&": return a & b;
            case "==": return a === b ? 1 : 0;
            case "!=": return a !== b ? 1 : 0;
            case "<": return a < b ? 1 : 0;
            case ">": return a > b ? 1 : 0;
            case "<=": return a <= b ? 1 : 0;
            case ">=": return a >= b ? 1 : 0;
            case "<<": return a << b;
            case ">>": return a >> b;
            case "+": return a + b;
            case "-": return a - b;
            case "*": return Math.imul(a, b);
            default:
                // The operand can belong to a branch that && or || does not need.
                return b === 0 ? 0 : op === "/" ? Math.trunc(a / b) : a % b;
        }
    }

    private unary(): number {
        const next = this.tokens[this.at++];
        if (!next) throw new GlslError(this.line, "missing expression in #if");
        switch (next.text) {
            case "!": return this.unary() ? 0 : 1;
            case "-": return -this.unary() | 0;
            case "+": return this.unary();
            case "~": return ~this.unary();
            case "(": {
                const value = this.binary(0);
                if (this.tokens[this.at++]?.text !== ")") throw new GlslError(this.line, "missing ')' in #if");
                return value;
            }
        }
        if (next.kind === "ident") return 0;
        if (next.kind !== "number" || /[.]|^(?!0[xX]).*[eEfF]/.test(next.text)) {
            throw new GlslError(this.line, `'${next.text}' is not an integer expression in #if`);
        }
        return parseInteger(next.text) | 0;
    }
}

export interface PreprocessOptions {
    /** Extensions of this context; each one also defines the macro of its name. */
    extensions?: Iterable<string>;
}

export function preprocess(source: string, options: PreprocessOptions = {}): PreprocessResult {
    return new Preprocessor(options).run(source);
}

class Preprocessor {
    private readonly macros = new Map<string, Macro>();
    private readonly known: Set<string>;
    private readonly result: PreprocessResult = {
        tokens: [], version: DEFAULT_VERSION, profile: null, extensions: new Set(), warnings: [],
    };
    private pending: Token[] = [];
    private readonly conditionals: Conditional[] = [];
    private line = 1;

    constructor(options: PreprocessOptions) {
        this.known = new Set(options.extensions ?? []);
        for (const name of this.known) this.define(name, "1");
    }

    run(source: string): PreprocessResult {
        this.define("__VERSION__", String(DEFAULT_VERSION));
        for (const text of stripComments(source).split("\n")) {
            const tokens: Token[] = [];
            const active = this.active();
            const isDirective = /^[\s\u0001]*#/.test(text);
            let last = this.line;
            if (active || isDirective) last = tokenizeLine(text, this.line, tokens);
            else for (const char of text) if (char === "\u0001") last++;
            const directiveLine = this.line;
            this.line = last + 1;
            if (isDirective) this.directive(tokens, directiveLine);
            else if (active) for (const next of tokens) this.pending.push(next);
        }
        if (this.conditionals.length) throw new GlslError(this.line - 1, "#if without #endif");
        this.flush();
        this.result.tokens.push(token("eof", "end of source", Math.max(1, this.line - 1)));
        return this.result;
    }

    private active(): boolean {
        return this.conditionals.length === 0 || this.conditionals[this.conditionals.length - 1].active;
    }

    private define(name: string, body: string): void {
        const tokens: Token[] = [];
        tokenizeLine(body, 0, tokens);
        this.macros.set(name, { params: null, body: tokens });
    }

    private flush(): void {
        if (!this.pending.length) return;
        for (const next of this.expand(this.pending)) this.result.tokens.push(next);
        this.pending = [];
    }

    private directive(tokens: Token[], line: number): void {
        const name = tokens[1]?.text;
        if (name === undefined) return;
        const rest = tokens.slice(2);
        if (this.conditional(name, rest, line) || !this.active()) return;
        this.flush();
        switch (name) {
            case "define": this.defineDirective(rest, line); break;
            case "undef": {
                if (rest[0]?.kind !== "ident") throw new GlslError(line, "#undef needs a name");
                this.macros.delete(rest[0].text);
                break;
            }
            case "version": this.version(rest, line); break;
            case "extension": this.extension(rest, line); break;
            case "line": {
                const values = this.expand(rest);
                if (values[0]?.kind !== "number") throw new GlslError(line, "#line needs a number");
                // Up to 1.50 the directive names its own line, from 3.30 on the next one.
                this.line = parseInteger(values[0].text) + (this.result.version >= 330 ? 0 : 1);
                break;
            }
            case "error": throw new GlslError(line, `#error ${rest.map(next => next.text).join(" ")}`);
            case "pragma": break;
            default: throw new GlslError(line, `unknown directive #${name}`);
        }
    }

    /** Handles the #if family; true when `name` belongs to it. */
    private conditional(name: string, rest: Token[], line: number): boolean {
        const top = this.conditionals[this.conditionals.length - 1];
        switch (name) {
            case "if": case "ifdef": case "ifndef": {
                const parentActive = this.active();
                let taken = false;
                if (parentActive) {
                    this.flush();
                    taken = name === "if" ? this.condition(rest, line)
                        : this.isDefined(this.nameOf(rest, line)) === (name === "ifdef");
                }
                this.conditionals.push({ parentActive, taken, active: taken, sawElse: false });
                return true;
            }
            case "elif": case "else": {
                if (!top || top.sawElse) throw new GlslError(line, `#${name} without #if`);
                this.flush();
                const open = top.parentActive && !top.taken;
                top.active = open && (name === "else" || this.condition(rest, line));
                top.taken ||= top.active;
                top.sawElse = name === "else";
                return true;
            }
            case "endif": {
                if (!top) throw new GlslError(line, "#endif without #if");
                this.flush();
                this.conditionals.pop();
                return true;
            }
        }
        return false;
    }

    private nameOf(tokens: Token[], line: number): string {
        if (tokens[0]?.kind !== "ident") throw new GlslError(line, "the directive needs a name");
        return tokens[0].text;
    }

    private isDefined(name: string): boolean {
        return this.macros.has(name) || name === "__LINE__" || name === "__FILE__";
    }

    private condition(tokens: Token[], line: number): boolean {
        const resolved: Token[] = [];
        for (let i = 0; i < tokens.length; i++) {
            if (tokens[i].text !== "defined") { resolved.push(tokens[i]); continue; }
            const paren = tokens[i + 1]?.text === "(";
            const name = tokens[i + (paren ? 2 : 1)];
            if (name?.kind !== "ident" || paren && tokens[i + 3]?.text !== ")") throw new GlslError(line, "bad use of 'defined'");
            resolved.push(token("number", this.isDefined(name.text) ? "1" : "0", line));
            i += paren ? 3 : 1;
        }
        return new ConditionParser(this.expand(resolved), line).evaluate();
    }

    private defineDirective(rest: Token[], line: number): void {
        const name = this.nameOf(rest, line);
        if (name === "defined" || name === "__VERSION__" || name === "__LINE__" || name === "__FILE__") {
            throw new GlslError(line, `the macro name '${name}' is reserved`);
        }
        const params = rest[1]?.text === "(" && rest[1].glued ? this.parameters(rest, line) : null;
        const body = rest.slice(params ? 3 + Math.max(0, params.length * 2 - 1) : 1);
        this.macros.set(name, { params, body });
    }

    private parameters(rest: Token[], line: number): string[] {
        const params: string[] = [];
        let at = 2;
        while (rest[at]?.text !== ")") {
            if (rest[at]?.kind !== "ident") throw new GlslError(line, "bad macro parameter list");
            params.push(rest[at++].text);
            if (rest[at]?.text === ",") at++;
            else if (rest[at]?.text !== ")") throw new GlslError(line, "bad macro parameter list");
        }
        return params;
    }

    private version(rest: Token[], line: number): void {
        const number = rest[0]?.kind === "number" ? parseInteger(rest[0].text) : NaN;
        const profile = rest[1]?.text ?? null;
        if (!VERSIONS.has(number)) throw new GlslError(line, `#version ${rest[0]?.text ?? ""} is not supported`);
        if (profile !== null && profile !== "core" && profile !== "compatibility" && profile !== "es") {
            throw new GlslError(line, `unknown profile '${profile}'`);
        }
        this.result.version = number;
        this.result.profile = number === 100 ? "es" : profile;
        this.define("__VERSION__", String(number));
        if (this.result.profile === "es") this.define("GL_ES", "1");
        else if (number >= 150) {
            this.define("GL_core_profile", "1");
            if (profile === "compatibility") this.define("GL_compatibility_profile", "1");
        }
    }

    private extension(rest: Token[], line: number): void {
        const name = this.nameOf(rest, line);
        const behavior = rest[2]?.text;
        if (rest[1]?.text !== ":" || !behavior || !/^(?:require|enable|warn|disable)$/.test(behavior)) {
            throw new GlslError(line, "bad #extension directive");
        }
        if (name === "all") {
            if (behavior === "require" || behavior === "enable") throw new GlslError(line, `'all' cannot be ${behavior}d`);
            return;
        }
        if (!this.known.has(name)) {
            if (behavior === "require") throw new GlslError(line, `extension '${name}' is not supported`);
            if (behavior !== "disable") this.result.warnings.push({ line, message: `extension '${name}' is not supported` });
        } else if (behavior === "disable") this.result.extensions.delete(name);
        else this.result.extensions.add(name);
    }

    private expand(tokens: readonly Token[]): Token[] {
        const out: Token[] = [];
        const input = [...tokens].reverse();
        while (input.length) {
            const next = input.pop()!;
            if (next.kind !== "ident" || next.hide?.has(next.text)) { out.push(next); continue; }
            if (next.text === "__LINE__" || next.text === "__FILE__") {
                out.push(token("number", next.text === "__LINE__" ? String(next.line) : "0", next.line));
                continue;
            }
            const macro = this.macros.get(next.text);
            if (!macro) { out.push(next); continue; }
            let args: Token[][] | null = null;
            if (macro.params) {
                if (input[input.length - 1]?.text !== "(") { out.push(next); continue; }
                args = this.macroArguments(next, macro.params.length, input);
            }
            const hide = new Set(next.hide ?? []).add(next.text);
            const body = this.substitute(macro, args, next, hide);
            for (let i = body.length - 1; i >= 0; i--) input.push(body[i]);
        }
        return out;
    }

    private macroArguments(name: Token, expected: number, input: Token[]): Token[][] {
        input.pop();
        const args: Token[][] = [[]];
        for (let depth = 0; ;) {
            const next = input.pop();
            if (!next) throw new GlslError(name.line, `missing ')' after macro '${name.text}'`);
            if (next.text === ")" && depth === 0) break;
            if (next.text === "(") depth++;
            else if (next.text === ")") depth--;
            if (next.text === "," && depth === 0) args.push([]);
            else args[args.length - 1].push(next);
        }
        const count = expected === 0 && args.length === 1 && args[0].length === 0 ? 0 : args.length;
        if (count !== expected) throw new GlslError(name.line, `macro '${name.text}' takes ${expected} arguments, not ${count}`);
        return args;
    }

    private substitute(macro: Macro, args: Token[][] | null, at: Token, hide: ReadonlySet<string>): Token[] {
        const out: Token[] = [];
        const { body, params } = macro;
        const place = (next: Token): Token =>
            token(next.kind, next.text, at.line, next.hide ? new Set([...next.hide, ...hide]) : hide);
        for (let i = 0; i < body.length; i++) {
            const pasting = body[i].text === "##" && i > 0 && i + 1 < body.length;
            const next = pasting ? body[++i] : body[i];
            const param = args && next.kind === "ident" ? params!.indexOf(next.text) : -1;
            const raw = param < 0 ? [next] : pasting || body[i + 1]?.text === "##" ? args![param] : this.expand(args![param]);
            const placed = raw.map(place);
            if (pasting && out.length && placed.length) {
                const joined: Token[] = [];
                tokenizeLine(out.pop()!.text + placed.shift()!.text, at.line, joined);
                out.push(...joined.map(place));
            }
            out.push(...placed);
        }
        return out;
    }
}
