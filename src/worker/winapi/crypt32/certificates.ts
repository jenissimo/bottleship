/**
 * What a program has open of crypt32, and how it is laid out in its memory.
 *
 * There is no store of the system, and nobody checks a signature: a chain ends with the certificate that
 * it starts with, and is reported as what Windows calls one whose issuer it does not trust or know.
 */
import { layOut, type Block, type Structure } from "../block";
import { dataAt } from "../guest";
import { struct } from "../struct";
import { ERROR_INVALID_HANDLE, ERROR_NOT_ENOUGH_MEMORY, reject, type CryptGuest } from "./crypt-guest";
import { isSelfIssued, type Algorithm, type Certificate, type DerValue } from "./der";

export const X509_ASN_ENCODING = 1;

export interface Context {
    readonly address: number;
    readonly store: Store;
    readonly certificate: Certificate;
    /** The store that it is in has one of them. */
    references: number;
}

export interface Store {
    readonly address: number;
    /** What is in it, the newest first. */
    readonly contexts: Context[];
    /** Its contexts that exist, in it or not. They name it, so it stays where it is. */
    alive: number;
    open: boolean;
}

/** `watch` hears after every change whether anything is open. */
export class Certificates {
    private readonly stores = new Map<number, Store>();
    private readonly contexts = new Map<number, Context>();
    private readonly chains = new Map<number, Context>();
    /** The one of certificates that are added to none. */
    private loose: Store | undefined;

    constructor(private readonly watch: (open: boolean) => void = () => {}) {}

    /** Forgets everything. The memory goes with the program. */
    clear(): void {
        for (const opened of [this.stores, this.contexts, this.chains]) opened.clear();
        this.loose = undefined;
    }

    open(guest: CryptGuest): number {
        const store = createStore(guest, true);
        this.stores.set(store.address, store);
        this.changed();
        return store.address;
    }

    store(address: number): Store { return this.stores.get(address) ?? reject(ERROR_INVALID_HANDLE); }
    context(address: number): Context | undefined { return this.contexts.get(address); }

    /** Returns whether the program used none of its certificates any more. */
    close(guest: CryptGuest, store: Store, force: boolean): boolean {
        this.stores.delete(store.address);
        for (const context of store.contexts.splice(0)) this.release(guest, context);
        const { alive } = store;
        if (force) for (const context of this.contexts.values()) if (context.store === store) this.end(guest, context);
        store.open = false;
        this.settle(guest, store);
        return alive === 0;
    }

    /** `replaced` leaves the store for it. Without a store the certificate belongs to nobody yet. */
    add(guest: CryptGuest, store: Store | undefined, certificate: Certificate, replaced?: Context): Context {
        const owner = store ?? (this.loose ??= createStore(guest, false)), address = place(guest, layContext(certificate, owner.address));
        const context: Context = { address, store: owner, certificate, references: store ? 1 : 0 };
        this.contexts.set(address, context);
        ++owner.alive;
        if (replaced) {
            owner.contexts.splice(owner.contexts.indexOf(replaced), 1);
            this.release(guest, replaced);
        }
        store?.contexts.unshift(context);
        this.changed();
        return context;
    }

    release(guest: CryptGuest, context: Context): void {
        if (--context.references <= 0) this.end(guest, context);
    }

    addChain(guest: CryptGuest, context: Context, time: bigint, flags: number): number {
        const chain = place(guest, layChain(context, time, flags));
        ++context.references;
        this.chains.set(chain, context);
        this.changed();
        return chain;
    }

    freeChain(guest: CryptGuest, chain: number): void {
        const context = this.chains.get(chain);
        if (!context) return;
        this.chains.delete(chain);
        guest.free(chain);
        // A store that was closed by force has taken the certificate away, and another one can be there now.
        if (this.contexts.get(context.address) === context) this.release(guest, context);
        this.changed();
    }

    private end(guest: CryptGuest, context: Context): void {
        this.contexts.delete(context.address);
        guest.free(context.address);
        --context.store.alive;
        this.settle(guest, context.store);
    }

    private settle(guest: CryptGuest, store: Store): void {
        if (!store.open && !store.alive) {
            if (store === this.loose) this.loose = undefined;
            guest.free(store.address);
        }
        this.changed();
    }

    private changed(): void { this.watch(this.stores.size + this.contexts.size + this.chains.size > 0); }
}

const allocate = (guest: CryptGuest, size: number): number => guest.allocate(size) || reject(ERROR_NOT_ENOUGH_MEMORY);

const createStore = (guest: CryptGuest, open: boolean): Store => ({ address: allocate(guest, guest.memory.pointerSize), contexts: [], alive: 0, open });

/** Puts what `lay` makes into memory of its own. */
function place(guest: CryptGuest, lay: (block: Block) => void): number {
    const { memory } = guest, { length } = layOut(0, memory.pointerSize, lay), address = allocate(guest, length);
    dataAt(memory, address, length).set(layOut(address, memory.pointerSize, lay));
    return address;
}

/** CERT_CONTEXT with its CERT_INFO. */
function layContext(certificate: Certificate, store: number) {
    const { bytes, version, serial, signature, issuer, from, until, subject, algorithm, key, issuerId, subjectId, extensions } = certificate;
    return (block: Block): void => {
        const context = block.slots(5), info = block.slots(24, 2), der = block.add(bytes);
        const encoded = ({ start, end }: DerValue) => info.put(end - start, der + start);
        const identify = ({ oid, parameters }: Algorithm) => {
            info.put(block.text(oid));
            if (parameters) encoded(parameters);
            else info.put(0, 0);
        };
        const bits = (value: DerValue | undefined) => {
            // The first byte tells how many bits of the last one do not count.
            if (value) info.put(value.end - value.body - 1, der + value.body + 1, bytes[value.body]!);
            else info.put(0, 0, 0);
        };
        context.put(X509_ASN_ENCODING, der, bytes.length, info.address, store);
        // CRYPT_INTEGER_BLOB has the lowest byte first.
        info.put(version, serial.end - serial.body, block.add(bytes.slice(serial.body, serial.end).reverse()));
        identify(signature);
        encoded(issuer.encoded);
        info.time(from);
        info.time(until);
        encoded(subject.encoded);
        identify(algorithm);
        bits(key);
        bits(issuerId);
        bits(subjectId);
        const list = block.slots(4 * extensions.length);
        info.put(extensions.length, extensions.length ? list.address : 0);
        for (const { oid, critical, value: { body, end } } of extensions) list.put(block.text(oid), +critical, end - body, der + body);
    };
}

const CHAIN = struct({
    bytes: "u32", errors: "u32", info: "u32", count: "u32", list: "ptr", lowerCount: "u32", lower: "ptr", hasFreshness: "u32", freshness: "u32",
    flags: "u32", id0: "u32", id1: "u32", id2: "u32", id3: "u32",
});
const SIMPLE_CHAIN = struct({
    bytes: "u32", errors: "u32", info: "u32", count: "u32", list: "ptr", trustList: "ptr", hasFreshness: "u32", freshness: "u32",
});
const CHAIN_ELEMENT = struct({
    bytes: "u32", context: "ptr", errors: "u32", info: "u32", revocation: "ptr", issuanceUsage: "ptr", applicationUsage: "ptr", extendedError: "ptr",
});
const NOT_TIME_VALID = 1, UNTRUSTED_ROOT = 0x20, REVOCATION_STATUS_UNKNOWN = 0x40, PARTIAL_CHAIN = 0x10000, OFFLINE_REVOCATION = 0x1000000;
const HAS_NAME_MATCH_ISSUER = 4, IS_SELF_SIGNED = 8, HAS_PREFERRED_ISSUER = 0x100;
/** CERT_CHAIN_REVOCATION_CHECK_END_CERT, _CHAIN and _CHAIN_EXCLUDE_ROOT. */
const REVOCATION_CHECKS = 0x70000000;

/** CERT_CHAIN_CONTEXT of this certificate alone at `time`. */
function layChain({ address, certificate }: Context, time: bigint, flags: number) {
    const own = isSelfIssued(certificate), preferred = own ? HAS_PREFERRED_ISSUER : 0;
    const errors = (own ? UNTRUSTED_ROOT : flags & REVOCATION_CHECKS ? REVOCATION_STATUS_UNKNOWN | OFFLINE_REVOCATION : 0)
        | (time < certificate.from || time > certificate.until ? NOT_TIME_VALID : 0);
    return (block: Block): void => {
        const { pointerSize } = block, chainAt = CHAIN[pointerSize], simpleAt = SIMPLE_CHAIN[pointerSize], elementAt = CHAIN_ELEMENT[pointerSize];
        const chain = block.structure(chainAt.size), simple = block.structure(simpleAt.size), element = block.structure(elementAt.size);
        const status = ({ view }: Structure, at: { bytes: number; errors: number; info: number; size: number }, errors: number, info: number) => {
            view.setUint32(at.bytes, at.size, true);
            view.setUint32(at.errors, errors, true);
            view.setUint32(at.info, info, true);
        };
        for (const [structure, at, only] of [[chain, chainAt, simple], [simple, simpleAt, element]] as const) {
            status(structure, at, own ? errors : errors | PARTIAL_CHAIN, preferred);
            structure.view.setUint32(at.count, 1, true);
            block.point(structure, at.list, block.list([only.address]));
        }
        status(element, elementAt, errors, HAS_NAME_MATCH_ISSUER | preferred | (own ? IS_SELF_SIGNED : 0));
        block.point(element, elementAt.context, address);
        // An empty list, for no policy at all.
        if (!own) block.point(element, elementAt.issuanceUsage, block.slots(2).address);
    };
}
