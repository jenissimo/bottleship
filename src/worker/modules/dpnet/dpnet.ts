import type { IModule } from "../../core/module";
import type { Process } from "../../core/process";
import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { BaseComObject, ComObjectFactory } from "../../core/com/base-com-object";
import { InterfaceRegistry } from "../../core/com/interface-registry";
import { createVTablesFromDescriptor, type VTableInfo } from "../../api/adapters/module-adapter";
import { dpnetModule } from "../../api/dpnet.api";
import { DirectPlayAddressApi } from "./address-api";
import { DirectPlay8NetworkApi } from "./network-api";
import { DirectPlayThreadPoolApi } from "./threadpool-api";
import { HleComServer } from '../../core/com/hle-com-server';
import { installDirectPlayRegistration } from '../directplay-registration';
import { DIRECTPLAY8_COM_CLASSES } from '../directplay-classes';
import { DirectPlayCallbackExecutor, type DirectPlayExecutorState } from "./executor";
import type { DirectPlayAddressState } from "./address-api";
import type { DirectPlay8PeerState } from "./network-api";
import { savestateParticipants, savestatesEnabled, stateKeys, type FieldPolicy } from "../../savestate/participant";
import { CaptureRefusal, objectCodecs } from "../../savestate/object-codecs";
import type { ComBaseState } from "../../core/com/base-com-object";
import type { SaveValue } from "../../savestate/value-codec";

export const DPNET_FIELDS = {
    name: 'transient', exports: 'host', process: 'host', tables: 'derive', addresses: 'save', peers: 'save', threadpool: 'save', comServer: 'transient',
} as const satisfies Record<string, FieldPolicy>;

export interface DpnetState {
    addresses: DirectPlayAddressState[];
    peers: DirectPlay8PeerState[];
    threadpoolViews: Array<[number, number]>;
    executor: DirectPlayExecutorState | null;
}

export const DPNET_SCHEMA = {
    module: DPNET_FIELDS,
    state: stateKeys<DpnetState>({ addresses: true, peers: true, threadpoolViews: true, executor: true }),
    address: stateKeys<DirectPlayAddressState>({ handle: true, components: true, userData: true, interfaces: true }),
    peer: stateKeys<DirectPlay8PeerState>({
        handle: true, role: true, initialized: true, routine: true, userContext: true, nextHandle: true, generation: true,
        connectGeneration: true, caps: true, spcaps: true, stats: true, localInfo: true,
    }),
    executor: stateKeys<DirectPlayExecutorState>({ target: true, queues: true }),
    queue: ['entry', 'handle', 'name'],
};

export class DirectPlay8ComObject extends BaseComObject {
    constructor(iid: string, vtable: number) { super(iid, vtable); }
    protected destroy(): void {}
}

export class Dpnet implements IModule {
    name = "dpnet";
    exports: Record<string, ThunkImplementation> = {};
    private process!: Process;
    private tables: Record<string, VTableInfo> = {};
    private addresses!: DirectPlayAddressApi;
    private peers!: DirectPlay8NetworkApi;
    private threadpool!: DirectPlayThreadPoolApi;
    private comServer!: HleComServer;
    get vtables(): Record<string, VTableInfo> { return this.tables; }
    get addressApi(): DirectPlayAddressApi { return this.addresses; }
    private executor(): DirectPlayCallbackExecutor | undefined { return this.process ? DirectPlayCallbackExecutor.existing(this.process) : undefined; }
    openForSavestate(): string[] {
        const out = [...(this.peers?.openForSavestate() ?? []), ...(this.executor()?.openForSavestate() ?? [])];
        if ((this.comServer?.lockCount ?? 0) > 0) out.push(`the class factory is locked ${this.comServer.lockCount} time(s)`);
        return out;
    }
    captureSavestate(): DpnetState {
        const open = this.openForSavestate();
        if (open.length) throw new Error(`dpnet: not idle: ${open.slice(0, 6).join(', ')}${open.length > 6 ? ', …' : ''}`);
        return {
            addresses: this.addresses?.captureSavestate() ?? [], peers: this.peers?.captureSavestate() ?? [],
            threadpoolViews: this.threadpool?.captureSavestate() ?? [], executor: this.executor()?.captureSavestate() ?? null,
        };
    }
    restoreSavestate(s: DpnetState): void {
        if ((this.comServer?.lockCount ?? 0) > 0) throw new Error('dpnet: the class factory of the fresh session is locked');
        if (!this.process && (s.addresses.length || s.peers.length || s.threadpoolViews.length)) throw new Error('dpnet: not initialized');
        this.addresses?.restoreSavestate(s.addresses);
        this.peers?.restoreSavestate(s.peers);
        this.threadpool?.restoreSavestate(s.threadpoolViews);
        const executor = this.executor();
        if (executor) executor.restoreSavestate(s.executor ?? { target: 0, queues: [] });
        else if (s.executor && (s.executor.target || s.executor.queues.length)) throw new Error('dpnet: the restored objects start no DirectPlay callback threads');
    }
    registerSavestate(): () => void {
        objectCodecs.add<DirectPlay8ComObject>({
            tag: 'dpnet-object',
            matches: (o): o is DirectPlay8ComObject => o instanceof DirectPlay8ComObject,
            capture: (o) => ({ base: BaseComObject.captureComBase(o) }),
            restore: (d: { base: ComBaseState }) => BaseComObject.restoreComBase(() => new DirectPlay8ComObject(d.base.iid, d.base.vtable), d.base),
        });
        return savestateParticipants.add({
            id: 'dpnet', version: 1, order: 74, covers: ['dpnet'], schema: DPNET_SCHEMA as unknown as SaveValue,
            capture: () => {
                try {
                    return this.captureSavestate() as unknown as SaveValue;
                } catch (e) {
                    throw e instanceof CaptureRefusal ? e : new CaptureRefusal(e instanceof Error ? e.message : String(e));
                }
            },
            restore: (saved) => this.restoreSavestate(saved as unknown as DpnetState),
        });
    }
    initialize(process: Process): void {
        if (savestatesEnabled()) this.registerSavestate();
        this.process = process;
        InterfaceRegistry.getInstance().registerFromModuleDescriptor(dpnetModule);
        this.tables = createVTablesFromDescriptor(process, dpnetModule);
        for (const iface of dpnetModule.interfaces ?? []) {
            if (!iface.iid) continue;
            const iid = iface.iid;
            ComObjectFactory.register(iid, class extends DirectPlay8ComObject {
                constructor(vtable: number) { super(iid, vtable); }
            });
        }
        this.addresses = new DirectPlayAddressApi(process, () => this.tables);
        this.addresses.install(this.exports);
        this.peers = new DirectPlay8NetworkApi(process, () => this.tables, this.addresses);
        this.peers.install(this.exports);
        this.threadpool = new DirectPlayThreadPoolApi(process, () => this.tables);
        this.threadpool.install(this.exports);
        this.comServer = new HleComServer(process, dpnetModule, () => this.tables, DIRECTPLAY8_COM_CLASSES);
        this.comServer.install(this.exports);
        installDirectPlayRegistration(this.exports, 'dpnet');
    }
    reset(): void { this.peers?.reset(); this.threadpool?.reset(); this.addresses?.reset(); this.comServer?.reset(); }
    recreateVTables(): void { this.tables = createVTablesFromDescriptor(this.process, dpnetModule); }
    reregisterExports(process: Process): void { this.process = process; }
}
