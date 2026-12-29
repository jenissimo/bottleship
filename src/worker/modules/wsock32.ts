/**
 * WSOCK32 (Winsock 1.1) module backed by the shared virtual LAN provider.
 */

import { IModule } from "../core/module";
import { wsock32Module } from "../api/wsock32.api";
import { Process } from "../core/process";
import { installWsaBlockingHooks } from "./wsa-blocking";
import { savestatesEnabled } from "../savestate/participant";
import { registerWinsockSavestate } from "./wsa-savestate";
import { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import {
    getWsaProcessState,
    type WsaProcessState,
    WsaSocketTable,
    makeSocketExports,
    createAsyncLookupStubs,
} from "./wsa-stub-shared";

export class Wsock32 implements IModule {
    name = "wsock32";
    exports: Record<string, ThunkImplementation> = {};
    private socketTable!: WsaSocketTable;
    private wsaState?: WsaProcessState;

    initialize(process: Process): void {
        const state = this.wsaState = getWsaProcessState(process);
        if (savestatesEnabled()) registerWinsockSavestate(process, state);
        this.socketTable = state.table;

        const setError = state.setError;
        const socketExports = makeSocketExports(this.socketTable, setError, state.counter, process, true);
        const asyncLookup = createAsyncLookupStubs(setError, process);

        const wsaAsyncSelect = socketExports.WSAAsyncSelect!;

        const publicSockets = new Set(wsock32Module.functions.map(fn => fn.name));
        Object.assign(this.exports, Object.fromEntries(Object.entries(socketExports).filter(([name]) => publicSockets.has(name))));
        this.exports["getpeername"] = socketExports.getpeername!;
        this.exports["getsockname"] = socketExports.getsockname!;
        this.exports["sendto"] = socketExports.sendto!;
        this.exports["recvfrom"] = socketExports.recvfrom!;
        this.exports["shutdown"] = socketExports.shutdown!;
        this.exports["WSAAsyncSelect"] = wsaAsyncSelect;
        this.exports["WSAAsyncGetHostByAddr"] = asyncLookup.WSAAsyncGetHostByAddr;
        this.exports["WSAAsyncGetHostByName"] = asyncLookup.WSAAsyncGetHostByName;
        this.exports["WSAAsyncGetProtoByNumber"] = asyncLookup.WSAAsyncGetProtoByNumber;
        this.exports["WSAAsyncGetProtoByName"] = asyncLookup.WSAAsyncGetProtoByName;
        this.exports["WSAAsyncGetServByPort"] = asyncLookup.WSAAsyncGetServByPort;
        this.exports["WSAAsyncGetServByName"] = asyncLookup.WSAAsyncGetServByName;
        this.exports["WSACancelAsyncRequest"] = asyncLookup.WSACancelAsyncRequest;
        this.exports["ioctlsocket"] = socketExports.ioctlsocket!;
        this.exports["setsockopt"] = socketExports.setsockopt!;
        this.exports["getsockopt"] = socketExports.getsockopt!;

        // Ordinal exports (PE imports by ord_N) — numbering per wsock32.dll's export table.
        this.exports["ord_1"] = socketExports.accept!;
        this.exports["ord_2"] = socketExports.bind!;
        this.exports["ord_3"] = socketExports.closesocket!;
        this.exports["ord_4"] = socketExports.connect!;
        this.exports["ord_5"] = socketExports.getpeername!;
        this.exports["ord_6"] = socketExports.getsockname!;
        this.exports["ord_7"] = socketExports.getsockopt!;
        this.exports["ord_8"] = socketExports.htonl!;
        this.exports["ord_9"] = socketExports.htons!;
        this.exports["ord_10"] = socketExports.inet_addr!;
        this.exports["ord_11"] = socketExports.inet_ntoa!;
        this.exports["ord_12"] = socketExports.ioctlsocket!;
        this.exports["ord_13"] = socketExports.listen!;
        this.exports["ord_14"] = socketExports.ntohl!;
        this.exports["ord_15"] = socketExports.ntohs!;
        this.exports["ord_16"] = socketExports.recv!;
        this.exports["ord_17"] = socketExports.recvfrom!;
        this.exports["ord_18"] = socketExports.select!;
        this.exports["ord_19"] = socketExports.send!;
        this.exports["ord_20"] = socketExports.sendto!;
        this.exports["ord_21"] = socketExports.setsockopt!;
        this.exports["ord_22"] = socketExports.shutdown!;
        this.exports["ord_23"] = socketExports.socket!;
        this.exports["ord_51"] = socketExports.gethostbyaddr!;
        this.exports["ord_52"] = socketExports.gethostbyname!;
        this.exports["ord_53"] = socketExports.getprotobyname!;
        this.exports["ord_54"] = socketExports.getprotobynumber!;
        this.exports["ord_55"] = socketExports.getservbyname!;
        this.exports["ord_56"] = socketExports.getservbyport!;
        this.exports["ord_57"] = socketExports.gethostname!;
        this.exports["ord_101"] = wsaAsyncSelect;
        this.exports["ord_102"] = asyncLookup.WSAAsyncGetHostByAddr;
        this.exports["ord_103"] = asyncLookup.WSAAsyncGetHostByName;
        this.exports["ord_104"] = asyncLookup.WSAAsyncGetProtoByNumber;
        this.exports["ord_105"] = asyncLookup.WSAAsyncGetProtoByName;
        this.exports["ord_106"] = asyncLookup.WSAAsyncGetServByPort;
        this.exports["ord_107"] = asyncLookup.WSAAsyncGetServByName;
        this.exports["ord_108"] = asyncLookup.WSACancelAsyncRequest;      // WSACancelAsyncRequest
        this.exports["ord_111"] = socketExports.WSAGetLastError!; // WSAGetLastError
        this.exports["ord_112"] = socketExports.WSASetLastError!; // WSASetLastError
        this.exports["ord_115"] = socketExports.WSAStartup!; // WSAStartup
        this.exports["ord_116"] = socketExports.WSACleanup!; // WSACleanup
        this.exports["ord_1107"] = socketExports.WSARecvEx!;
        this.exports["ord_1140"] = socketExports.TransmitFile!;
        this.exports["ord_1141"] = socketExports.AcceptEx!;
        this.exports["ord_1142"] = socketExports.GetAcceptExSockaddrs!;
        this.exports["ord_151"] = socketExports.__WSAFDIsSet!; // __WSAFDIsSet
        installWsaBlockingHooks(this.exports, wsock32Module, state, process);
    }

    reset(): void {
        this.wsaState?.reset();
    }
}
