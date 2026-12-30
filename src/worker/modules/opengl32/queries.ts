/**
 * Occlusion queries. A draw takes along the number of the query around it; the renderer counts the samples, and its
 * answer comes back a while after the batch in which the query ended (backends/webgpu/opengl/opengl-queries.ts).
 */

import { canCount } from "../../backends/webgpu/shared/occlusion-counters";
import { Mem } from "../../core/memory/mem-accessor";
import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { GL_CONTEXT_CORE_PROFILE_BIT } from "./capabilities";
import { GL_INVALID_ENUM, GL_INVALID_OPERATION, GL_INVALID_VALUE } from "./constants";
import type { OpenGLContext } from "./context";
import { fail, writeInts } from "./objects";

export const GL_SAMPLES_PASSED = 0x8914;
const GL_QUERY_COUNTER_BITS = 0x8864;
const GL_CURRENT_QUERY = 0x8865;
const GL_QUERY_RESULT = 0x8866;
const GL_QUERY_RESULT_AVAILABLE = 0x8867;

/** The longest that one question for an answer waits for it, in milliseconds. */
const MAX_WAIT = 10;
/** Queries that end in one batch; the renderer has places for more, but not without end. */
const MAX_ENDED = 1024;

export interface GLQuery {
    readonly name: number;
    /** Of its last use, for the renderer. */
    number: number;
    samples: number;
    isAvailable: boolean;
    /** The batch in which the program last asked whether the answer is there, and how often since. */
    askedIn: number;
    asked: number;
}

/** Of the last use of a query. @transient(numbers are unique for as long as this worker, and its renderer, exist) */
let lastNumber = 0;

export const createQuery = (name: number, samples = 0): GLQuery => ({ name, number: 0, samples, isAvailable: true, askedIn: 0, asked: 0 });

export function beginQuery(ctx: OpenGLContext, query: GLQuery): void {
    query.number = ++lastNumber;
    ctx.objects.activeQuery = query;
}

/** Answers for queries of which nothing was counted. */
export const noSamples = (queries: readonly number[]): Uint32Array<ArrayBuffer> => Uint32Array.from({ length: queries.length * 2 }, (_, i) => i & 1 ? 0 : queries[i >> 1]);

/** The queries whose answer is on its way. */
export class GLQueryAnswers {
    private readonly awaited = new Map<number, GLQuery>();
    private waiting: { readonly number: number; readonly wake: () => void }[] = [];
    /** Those that ended since the last batch went out. */
    private ended: number[] = [];

    get endedCount(): number { return this.ended.length; }

    expect(query: GLQuery): void {
        query.isAvailable = false;
        this.awaited.set(query.number, query);
        this.ended.push(query.number);
    }

    /** For the batch that goes out now, undefined for none. */
    take(): readonly number[] | undefined {
        const { ended } = this;
        if (!ended.length) return undefined;
        this.ended = [];
        return ended;
    }

    /** Pairs: query, samples. */
    accept(answers: Uint32Array): void {
        for (let i = 0; i < answers.length; i += 2) {
            const query = this.awaited.get(answers[i]);
            this.awaited.delete(answers[i]);
            // The program may have used the query again.
            if (query?.number !== answers[i]) continue;
            query.samples = answers[i + 1];
            query.isAvailable = true;
        }
        const { waiting } = this;
        if (!waiting.length) return;
        this.waiting = waiting.filter(({ number }) => this.awaited.has(number));
        for (const { number, wake } of waiting) if (!this.awaited.has(number)) wake();
    }

    /** The renderer that they were for is gone. */
    lose(): void {
        this.ended = [];
        this.accept(noSamples([...this.awaited.keys()]));
    }

    /** Until the answer to this use of a query is there, or for `limit` milliseconds. */
    wait(number: number, limit?: number): Promise<void> {
        return new Promise(resolve => {
            if (!this.awaited.has(number)) { resolve(); return; }
            const timer = limit === undefined ? undefined : setTimeout(() => {
                this.waiting = this.waiting.filter(entry => entry !== waiting);
                resolve();
            }, limit);
            const waiting = { number, wake: () => { clearTimeout(timer); resolve(); } };
            this.waiting.push(waiting);
        });
    }

    /** Until every answer is there. */
    async all(): Promise<void> {
        for (const number of [...this.awaited.keys()]) await this.wait(number);
    }
}

function hasCounter({ backend }: OpenGLContext): boolean {
    const device = backend?.getDevice();
    return !!device && canCount(device);
}

export function createQueryObjectExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    /** Sends the batch that waits for the program if the query ended in it: nothing else makes the renderer count. */
    const send = (): void => {
        if (!ctx.executor) ctx.objects.queryAnswers.lose();
        else if (ctx.objects.queryAnswers.endedCount) ctx.presenter?.flushForReadback();
    };

    /** `most`: the largest number that the program's type can hold. */
    const readObject = (most: number): ThunkImplementation => (_c, _m, args): number | Promise<number> => {
        const { queries, activeQuery, queryAnswers } = ctx.objects, query = queries.get(args[0] >>> 0), pname = args[1] >>> 0, address = args[2] >>> 0;
        if (!query || query === activeQuery) return fail(ctx, GL_INVALID_OPERATION);
        if (pname !== GL_QUERY_RESULT && pname !== GL_QUERY_RESULT_AVAILABLE) return fail(ctx, GL_INVALID_ENUM);
        const answer = (): number => {
            Mem.writeUint32(address, pname === GL_QUERY_RESULT ? Math.min(most, query.samples) : +query.isAvailable);
            return 0;
        };
        if (!query.isAvailable) send();
        if (query.isAvailable) return answer();
        if (pname === GL_QUERY_RESULT) return queryAnswers.wait(query.number).then(answer);
        // The answer comes as a message, which a program that asks again and again would hold up itself.
        const { batch } = ctx.frame;
        if (query.askedIn !== batch) {
            query.askedIn = batch;
            query.asked = 0;
            return answer();
        }
        return queryAnswers.wait(query.number, Math.min(++query.asked, MAX_WAIT)).then(answer);
    };

    return {
        glGenQueries: (_c, _m, args) => {
            const count = args[0] | 0;
            if (count < 0) return fail(ctx, GL_INVALID_VALUE);
            writeInts(args[1] >>> 0, Array.from({ length: count }, () => ctx.objects.queries.generate()));
            return 0;
        },
        glDeleteQueries: (_c, _m, args) => {
            const count = args[0] | 0, address = args[1] >>> 0;
            if (count < 0) return fail(ctx, GL_INVALID_VALUE);
            // One that counts at the moment goes on without its name.
            for (let i = 0; i < count; i++) ctx.objects.queries.delete(Mem.readUint32(address + i * 4) ?? 0);
            return 0;
        },
        glIsQuery: (_c, _m, args) => ctx.objects.queries.get(args[0] >>> 0) ? 1 : 0,
        glBeginQuery: (_c, _m, args) => {
            const { queries, activeQuery } = ctx.objects, name = args[1] >>> 0;
            if (args[0] >>> 0 !== GL_SAMPLES_PASSED) return fail(ctx, GL_INVALID_ENUM);
            if (!name || activeQuery || (ctx.offer.profile === GL_CONTEXT_CORE_PROFILE_BIT && !queries.isTaken(name))) return fail(ctx, GL_INVALID_OPERATION);
            const query = queries.get(name) ?? createQuery(name);
            queries.set(name, query);
            beginQuery(ctx, query);
            return 0;
        },
        glEndQuery: (_c, _m, args) => {
            const { objects, executor } = ctx, { activeQuery, queryAnswers } = objects;
            if (args[0] >>> 0 !== GL_SAMPLES_PASSED) return fail(ctx, GL_INVALID_ENUM);
            if (!activeQuery) return fail(ctx, GL_INVALID_OPERATION);
            objects.activeQuery = null;
            if (!hasCounter(ctx)) {
                // GL leaves the number open where a counter has no bits. Nothing must vanish because of it.
                const [width, height] = executor?.getDrawableSize() ?? [0, 0];
                Object.assign(activeQuery, { samples: width * height, isAvailable: true });
                return 0;
            }
            queryAnswers.expect(activeQuery);
            if (queryAnswers.endedCount >= MAX_ENDED) send();
            return 0;
        },
        glGetQueryiv: (_c, _m, args) => {
            const pname = args[1] >>> 0;
            if (args[0] >>> 0 !== GL_SAMPLES_PASSED || (pname !== GL_CURRENT_QUERY && pname !== GL_QUERY_COUNTER_BITS)) return fail(ctx, GL_INVALID_ENUM);
            writeInts(args[2] >>> 0, [pname === GL_CURRENT_QUERY ? ctx.objects.activeQuery?.name ?? 0 : hasCounter(ctx) ? 32 : 0]);
            return 0;
        },
        glGetQueryObjectiv: readObject(0x7FFFFFFF),
        glGetQueryObjectuiv: readObject(0xFFFFFFFF),
    };
}
