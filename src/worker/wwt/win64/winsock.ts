import { LogCategory, Logger } from "../../core/logger";
import { getProcessNetworkNamespace } from "../../core/process-network";
import type { System } from "../../core/system";
import { WSA, WsaSocketTable } from "../../modules/wsa-network";
import { PARKED } from "../../winapi/guest";
import { FileObject } from "../../winapi/kernel32/file-object";
import type { HandleGuest } from "../../winapi/kernel32/handles";
import { CONVERSION_EXPORTS } from "../../winapi/ws2_32/conversions";
import { EXTENSION_EXPORTS } from "../../winapi/ws2_32/extensions";
import { IOCTL_EXPORTS } from "../../winapi/ws2_32/ioctl";
import { ANSWER_ROOM, NAME_EXPORTS, type AnswerKind, type NameGuest } from "../../winapi/ws2_32/names";
import { OVERLAPPED_SOCKET_EXPORTS, type RequestGuest } from "../../winapi/ws2_32/overlapped";
import { SocketRequests } from "../../winapi/ws2_32/requests";
import { deliver, reject, writeOutput } from "../../winapi/ws2_32/socket-guest";
import { SOCKET_EXPORTS } from "../../winapi/ws2_32/sockets";
import { WsaStartupCount } from "../../winapi/ws2_32/startup";
import type { Win64Handles } from "./handles";
import type { Win64Heap } from "./heap";
import type { Win64Machine } from "./machine";
import { defineShared } from "./shared";

export function installWin64Winsock(machine: Win64Machine, system: Pick<System, "fileSystem">, caller: HandleGuest, handles: Win64Handles, heap: Win64Heap) {
    const { imports, memory } = machine;
    /** What WinSock keeps for each thread. */
    const answers = new Map<number, Partial<Record<AnswerKind, number>>>();
    const extensions = new Map<string, number>();
    const closeSockets = () => { handles.sockets?.reset(); };
    let requests: SocketRequests | undefined;

    const guest: NameGuest & RequestGuest = {
        ...caller, startups: new WsaStartupCount(closeSockets), files: system.fileSystem,
        get sockets() { return handles.sockets ??= new WsaSocketTable(getProcessNetworkNamespace().network); },
        get requests() {
            return requests ??= new SocketRequests(this.sockets, {
                memory, kernel: caller.kernel, ports: handles.ports, epoch: 0,
                publish(output, wanted, done) { queueMicrotask(() => { if (wanted()) done(writeOutput(memory, output)); }); },
            });
        },
        reporter: () => caller.kernel.captureLastError(),
        finishLater(work, failed, report) {
            // Sign-extended, because INVALID_SOCKET fills the register.
            machine.suspendAsync(work.then(answer => BigInt(deliver(memory, answer, failed, report))));
            return PARKED;
        },
        answerRoom(kind) {
            const thread = caller.kernel.getCurrentThreadId(), kept = answers.get(thread) ?? {};
            answers.set(thread, kept);
            return kept[kind] ||= Number(heap.alloc(ANSWER_ROOM[kind]));
        },
        allocateChain: size => Number(heap.alloc(size)),
        freeChain: address => { heap.free(BigInt(address)); },
        openFile(handle) {
            const file = handles.file(handle);
            return file instanceof FileObject ? file.vfsHandle : undefined;
        },
        routine() {
            Logger.warn(LogCategory.SYSTEM, "The program wants a completion routine, and threads of an AMD64 program do not run any yet");
            return reject(WSA.EOPNOTSUPP);
        },
        extension: name => extensions.get(name)!,
    };
    defineShared(imports, "ws2_32.dll", guest, { ...SOCKET_EXPORTS, ...CONVERSION_EXPORTS, ...NAME_EXPORTS, ...OVERLAPPED_SOCKET_EXPORTS, ...IOCTL_EXPORTS });
    const { AcceptEx, GetAcceptExSockaddrs, TransmitFile } = EXTENSION_EXPORTS;
    defineShared(imports, "mswsock.dll", guest, { AcceptEx: AcceptEx!, GetAcceptExSockaddrs: GetAcceptExSockaddrs!, TransmitFile: TransmitFile! });
    // The DLL exports only those. A program gets the addresses of the others, and can get all of them, from WSAIoctl.
    defineShared({
        define(_dll, name, handler) {
            const address = imports.thunk(handler, String(name));
            extensions.set(String(name), Number(address));
            return address;
        },
    }, "mswsock.dll", guest, EXTENSION_EXPORTS);
    return { dispose: closeSockets };
}
