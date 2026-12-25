export const GPU_REPLY_TIMEOUT_MS = 10_000;

export class GpuReplyTimeout extends Error {
    constructor(what: string, ms: number) {
        super(`${what} did not answer within ${ms} ms`);
        this.name = "GpuReplyTimeout";
    }
}

export async function withGpuTimeout<T>(what: string, reply: Promise<T>, ms = GPU_REPLY_TIMEOUT_MS): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new GpuReplyTimeout(what, ms)), ms); });
    try { return await Promise.race([reply, limit]); } finally { clearTimeout(timer); }
}
