import type { Process } from "../../core/process";
import type { WsaProcessState } from "../../modules/wsa-stub-shared";
import { ANSWER_ROOM, type AnswerKind, type NameGuest } from "./names";
import { SocketGuest32 } from "./socket-guest32";

/** An i386 program that looks names up. Savestates know the memory of its answers as WsaGuestBuffers. */
export class NameGuest32 extends SocketGuest32 implements NameGuest {
    private readonly buffers: WsaProcessState["buffers"];

    constructor({ table, setError, counter, buffers }: Pick<WsaProcessState, "table" | "setError" | "counter" | "buffers">, private readonly process: Process) {
        super(table, setError, counter);
        this.buffers = buffers;
    }

    answerRoom(kind: AnswerKind): number {
        const { buffers, sockets: { generation } } = this;
        if (kind === "protocol") return buffers.protoent ||= this.allocate(ANSWER_ROOM.protocol);
        if (kind === "service") return buffers.servent ||= this.allocate(ANSWER_ROOM.service);
        // The other two are in one block for each thread.
        const thread = this.kernel.getCurrentThreadId(), old = buffers.hostent.get(thread);
        const ptr = old?.generation === generation ? old.ptr : this.allocate(ANSWER_ROOM.host + ANSWER_ROOM.text);
        if (!ptr) return 0;
        buffers.hostent.set(thread, { generation, ptr });
        return kind === "host" ? ptr : ptr + ANSWER_ROOM.host;
    }

    allocateChain(size: number): number {
        const chain = this.allocate(size);
        if (chain) this.buffers.addrinfo.set(chain, [chain]);
        return chain;
    }

    freeChain(chain: number): void {
        for (const block of this.buffers.addrinfo.get(chain) ?? []) this.process.memory.free(block);
        this.buffers.addrinfo.delete(chain);
    }

    private allocate(size: number): number {
        try { return this.process.memory.alloc(size, "THUNK_DATA", "rw") >>> 0; } catch { return 0; }
    }
}
