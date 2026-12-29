import { WsaSocketTable } from "../../modules/wsa-network";
import { getProcessNetworkNamespace } from "../../core/process-network";
import { PARKED } from "../../winapi/guest";
import type { HandleGuest } from "../../winapi/kernel32/handles";
import { CONVERSION_EXPORTS } from "../../winapi/ws2_32/conversions";
import { ANSWER_ROOM, NAME_EXPORTS, type AnswerKind, type NameGuest } from "../../winapi/ws2_32/names";
import { deliver } from "../../winapi/ws2_32/socket-guest";
import { SOCKET_EXPORTS } from "../../winapi/ws2_32/sockets";
import { WsaStartupCount } from "../../winapi/ws2_32/startup";
import type { Win64Handles } from "./handles";
import type { Win64Heap } from "./heap";
import type { Win64Machine } from "./machine";
import { defineShared } from "./shared";

export function installWin64Winsock(machine: Win64Machine, caller: HandleGuest, handles: Win64Handles, heap: Win64Heap) {
    /** What WinSock keeps for each thread. */
    const answers = new Map<number, Partial<Record<AnswerKind, number>>>();
    const closeSockets = () => { handles.sockets?.reset(); };

    const guest: NameGuest = {
        ...caller, startups: new WsaStartupCount(closeSockets),
        get sockets() { return handles.sockets ??= new WsaSocketTable(getProcessNetworkNamespace().network); },
        reporter: () => caller.kernel.captureLastError(),
        finishLater(work, failed, report) {
            // Sign-extended, because INVALID_SOCKET fills the register.
            machine.suspendAsync(work.then(answer => BigInt(deliver(machine.memory, answer, failed, report))));
            return PARKED;
        },
        answerRoom(kind) {
            const thread = caller.kernel.getCurrentThreadId(), kept = answers.get(thread) ?? {};
            answers.set(thread, kept);
            return kept[kind] ||= Number(heap.alloc(ANSWER_ROOM[kind]));
        },
        allocateChain: size => Number(heap.alloc(size)),
        freeChain: address => { heap.free(BigInt(address)); },
    };
    defineShared(machine.imports, "ws2_32.dll", guest, { ...SOCKET_EXPORTS, ...CONVERSION_EXPORTS, ...NAME_EXPORTS });
    return { dispose: closeSockets };
}
