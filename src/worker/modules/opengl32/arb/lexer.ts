/** Tokens of an ARB assembly program. Offsets count characters of a string that holds one per byte. */

export class AssemblyError extends Error {
    /** Offset `glGetIntegerv(GL_PROGRAM_ERROR_POSITION_ARB)` answers. */
    constructor(readonly position: number, message: string) { super(message); }
}

export interface Token { readonly kind: "word" | "number" | "mark" | "end"; readonly text: string; readonly at: number }

const SPACE = /(?:[ \t\r\n]+|#[^\r\n]*)*/y;
// "2D" is a texture target, and "0..3" a range, not the numbers "0." and ".3".
const TOKEN = /([123]D(?![\w$])|[A-Za-z_$][\w$]*)|((?:\d+\.(?!\.)\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?)|\.\.|[;,.{}[\]=+-]/y;

function tokenize(text: string, start: number): Token[] {
    const tokens: Token[] = [];
    for (let at = start; ;) {
        SPACE.lastIndex = at;
        SPACE.exec(text);
        at = SPACE.lastIndex;
        TOKEN.lastIndex = at;
        const found = at < text.length ? TOKEN.exec(text) : null;
        if (!found) {
            if (at < text.length) throw new AssemblyError(at, `unexpected character "${text[at]}"`);
            tokens.push({ kind: "end", text: "", at });
            return tokens;
        }
        tokens.push({ kind: found[1] ? "word" : found[2] ? "number" : "mark", text: found[0], at });
        // What follows the program is not part of it.
        if (found[0] === "END") return tokens;
        at = TOKEN.lastIndex;
    }
}

export class Tokens {
    private readonly list: readonly Token[];
    private next = 0;

    constructor(text: string, start: number) {
        this.list = tokenize(text, start);
    }

    peek(ahead = 0): Token {
        return this.list[Math.min(this.next + ahead, this.list.length - 1)];
    }

    take(): Token {
        const token = this.peek();
        this.next++;
        return token;
    }

    accept(text: string): boolean {
        if (this.peek().text !== text) return false;
        this.next++;
        return true;
    }

    expect(text: string): void {
        if (!this.accept(text)) this.fail(`"${text}"`);
    }

    fail(expected: string): never {
        const { kind, text, at } = this.peek();
        throw new AssemblyError(at, `expected ${expected}, found ${kind === "end" ? "the end of the text" : `"${text}"`}`);
    }

    word(what: string): Token {
        return this.peek().kind === "word" ? this.take() : this.fail(what);
    }

    oneOf<T extends string>(names: readonly T[]): T {
        const { text } = this.peek();
        const name = names.find(candidate => candidate === text);
        if (name === undefined) return this.fail(names.map(candidate => `"${candidate}"`).join(" or "));
        this.next++;
        return name;
    }

    /** `.name`, where the dot could also begin a swizzle. */
    acceptMember<T extends string>(names: readonly T[]): T | null {
        if (this.peek().text !== ".") return null;
        const name = names.find(candidate => candidate === this.peek(1).text);
        if (name === undefined) return null;
        this.next += 2;
        return name;
    }

    /** An integer below `limit`. */
    integer(limit: number, what: string): number {
        const { text, at } = this.peek();
        if (!/^\d+$/.test(text)) return this.fail(what);
        if (Number(text) >= limit) throw new AssemblyError(at, `${what} ${text} is out of range, the highest is ${limit - 1}`);
        this.next++;
        return Number(text);
    }

    index(limit: number, what: string): number {
        this.expect("[");
        const value = this.integer(limit, what);
        this.expect("]");
        return value;
    }

    /** `[n]`, or 0 without it. */
    optionalIndex(limit: number, what: string): number {
        return this.peek().text === "[" ? this.index(limit, what) : 0;
    }
}
