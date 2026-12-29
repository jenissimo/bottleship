import type { System } from "../../core/system";
import type { Win64Call, Win64Handler } from "./abi";
import type { Win64Handles } from "./handles";
import type { Win64Heap } from "./heap";
import type { Win64Machine } from "./machine";
import { WRITE, Win64AccessViolation, type Win64Memory } from "./memory";
import { fileTimeNow } from "../../runtime/filesystem/file-time";

const BAD_HANDLE = 6, NO_MEMORY = 8, INVALID_DATA = 13, NOT_SUPPORTED = 50, INVALID_PARAMETER = 87, NOACCESS = 998;
const CRYPT_E_NOT_FOUND = 0x80092004, CRYPT_E_EXISTS = 0x80092005, CRYPT_E_PENDING_CLOSE = 0x8009200f;
const ASN1_CORRUPT = 0x80093103, ASN1_BADTAG = 0x8009310b;
const X509_ASN_ENCODING = 1, ADD_NEW = 1, ADD_USE_EXISTING = 2, ADD_REPLACE = 3, ADD_ALWAYS = 4;
const CLOSE_FORCE = 1, CLOSE_CHECK = 2;
const NOT_TIME_VALID = 1, UNTRUSTED_ROOT = 0x20, PARTIAL_CHAIN = 0x10000;
const CONTEXT_SIZE = 40, INFO_SIZE = 208, EXTENSION_SIZE = 32;

class CryptoFailure extends Error {
    constructor(readonly code: number) { super("Crypt32 error " + code.toString(16)); }
}

function error(code: number): never { throw new CryptoFailure(code); }
function codeOf(e: unknown): number {
    if (e instanceof CryptoFailure) return e.code;
    if (e instanceof Win64AccessViolation) return NOACCESS;
    if (e instanceof RangeError) return NO_MEMORY;
    throw e;
}

interface DerValue { tag: number; start: number; body: number; end: number }

// DER lengths are definite, minimally encoded and bounded by the enclosing TLV.
class Reader {
    private cursor: number;
    private readonly limit: number;

    constructor(readonly bytes: Uint8Array, container?: DerValue) {
        this.cursor = container?.body ?? 0;
        this.limit = container?.end ?? bytes.length;
    }
    get tag() { return this.cursor < this.limit ? this.bytes[this.cursor] : -1; }
    finish() { if (this.cursor !== this.limit) error(ASN1_CORRUPT); }
    take(expected?: number): DerValue {
        const start = this.cursor;
        if (start + 2 > this.limit) error(ASN1_CORRUPT);
        const tag = this.bytes[this.cursor++];
        if (!tag || (tag & 31) === 31 || (expected !== undefined && tag !== expected)) error(ASN1_BADTAG);
        let count = this.bytes[this.cursor++];
        if (count >= 128) {
            const width = count - 128;
            if (!width || width > 4 || this.cursor + width > this.limit || !this.bytes[this.cursor]) error(ASN1_CORRUPT);
            count = 0;
            for (let i = 0; i < width; ++i) count = count * 256 + this.bytes[this.cursor++];
            if (count < 128) error(ASN1_CORRUPT);
        }
        const body = this.cursor;
        this.cursor += count;
        if (this.cursor > this.limit) error(ASN1_CORRUPT);
        return { tag, start, body, end: this.cursor };
    }
    sequence(tag = 0x30) { return new Reader(this.bytes, this.take(tag)); }
    integer(): DerValue {
        const v = this.take(2);
        if (v.body === v.end || this.bytes[v.body] & 128 ||
            (v.end > v.body + 1 && !this.bytes[v.body] && this.bytes[v.body + 1] < 128)) error(ASN1_CORRUPT);
        return v;
    }
    oid(): string {
        const v = this.take(6);
        const parts: number[] = [];
        let n = 0;
        for (let i = v.body; i < v.end; ++i) {
            const b = this.bytes[i];
            if (!n && b === 128) error(ASN1_CORRUPT);
            n = n * 128 + (b & 127);
            if (!Number.isSafeInteger(n)) error(ASN1_CORRUPT);
            if (b < 128) {
                if (!parts.length) {
                    const first = Math.min(2, Math.floor(n / 40));
                    parts.push(first, n - first * 40);
                } else parts.push(n);
                n = 0;
            }
        }
        if (!parts.length || n) error(ASN1_CORRUPT);
        return parts.join(".");
    }
    algorithm() {
        const seq = this.sequence(), oid = seq.oid(), params = seq.tag === -1 ? undefined : seq.take();
        if (params?.tag === 5 && params.body !== params.end) error(ASN1_CORRUPT);
        seq.finish();
        return { oid, params };
    }
    bits(tag = 3) {
        const v = this.take(tag), unused = this.bytes[v.body];
        if (v.body + 1 >= v.end || unused > 7 || (this.bytes[v.end - 1] & ((1 << unused) - 1))) error(ASN1_CORRUPT);
        return v;
    }
    name() {
        const v = this.take(0x30), seq = new Reader(this.bytes, v);
        while (seq.tag !== -1) {
            const set = seq.sequence(0x31);
            if (set.tag === -1) error(ASN1_CORRUPT);
            while (set.tag !== -1) {
                const attribute = set.sequence();
                attribute.oid();
                attribute.take();
                attribute.finish();
            }
        }
        return v;
    }
    time() {
        const v = this.take();
        if (v.tag !== 23 && v.tag !== 24) error(ASN1_BADTAG);
        if (v.end - v.body !== (v.tag === 23 ? 13 : 15)) error(ASN1_CORRUPT);
        const digits = String.fromCharCode(...this.bytes.subarray(v.body, v.end));
        if (!/^\d+Z$/.test(digits)) error(ASN1_CORRUPT);
        let year = Number(digits.slice(0, -11));
        if (v.tag === 23) year += year < 50 ? 2000 : 1900;
        const month = Number(digits.slice(-11, -9)), day = Number(digits.slice(-9, -7));
        const hour = Number(digits.slice(-7, -5)), min = Number(digits.slice(-5, -3)), sec = Number(digits.slice(-3, -1));
        const ms = Date.UTC(year, month - 1, day, hour, min, sec);
        if (year < 1601 || month < 1 || month > 12 || day < 1 || new Date(ms).getUTCDate() !== day ||
            hour > 23 || min > 59 || sec > 59) error(ASN1_CORRUPT);
        return BigInt(ms + 11_644_473_600_000) * 10_000n;
    }
}

function parseCertificate(bytes: Uint8Array) {
    const reader = new Reader(bytes), cert = reader.sequence(), tbs = cert.sequence();
    reader.finish();
    let version = 0;
    if (tbs.tag === 0xa0) {
        const field = tbs.sequence(0xa0), v = field.integer();
        version = bytes[v.body];
        if (v.end !== v.body + 1 || version > 2) error(ASN1_CORRUPT);
        field.finish();
    }
    const serial = tbs.integer(), signature = tbs.algorithm(), issuer = tbs.name();
    const validity = tbs.sequence(), from = validity.time(), until = validity.time();
    validity.finish();
    const subject = tbs.name(), spki = tbs.sequence(), algorithm = spki.algorithm(), key = spki.bits();
    spki.finish();
    const issuerId = version && tbs.tag === 0x81 ? tbs.bits(0x81) : undefined;
    const subjectId = version && tbs.tag === 0x82 ? tbs.bits(0x82) : undefined;
    const extensions: { oid: string; critical: boolean; value: DerValue }[] = [];
    if (version === 2 && tbs.tag === 0xa3) {
        const wrapper = tbs.sequence(0xa3), list = wrapper.sequence();
        wrapper.finish();
        const seen = new Set<string>();
        while (list.tag !== -1) {
            const ext = list.sequence(), oid = ext.oid();
            if (seen.has(oid)) error(ASN1_CORRUPT);
            seen.add(oid);
            const critical = ext.tag === 1;
            if (critical) {
                const v = ext.take(1);
                if (v.end !== v.body + 1 || bytes[v.body] !== 255) error(ASN1_CORRUPT);
            }
            extensions.push({ oid, critical, value: ext.take(4) });
            ext.finish();
        }
        if (!extensions.length) error(ASN1_CORRUPT);
    }
    tbs.finish();
    if (cert.algorithm().oid !== signature.oid) error(ASN1_CORRUPT);
    cert.bits();
    cert.finish();
    const encoded = (v: DerValue) => bytes.subarray(v.start, v.end);
    const selfIssued = equal(encoded(issuer), encoded(subject));
    return { bytes, version, serial, signature, issuer, from, until, subject, algorithm, key,
        issuerId, subjectId, extensions, selfIssued };
}

type Certificate = ReturnType<typeof parseCertificate>;
interface Store { handle: bigint; certificates: Certificate[]; contexts: Set<bigint>; }
interface Context { store: Store; certificate: Certificate; refs: number; }

function equal(a: Uint8Array, b: Uint8Array): boolean {
    return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function makeContext(memory: Win64Memory, heap: Win64Heap, store: Store, cert: Certificate): bigint {
    const { bytes, serial, signature, algorithm, extensions } = cert;
    const oidBytes = extensions.reduce((length, ext) => length + ext.oid.length + 1, 0);
    const extBytes = extensions.length * EXTENSION_SIZE, serialSize = serial.end - serial.body;
    const block = heap.alloc(CONTEXT_SIZE + INFO_SIZE + extBytes + bytes.length + serialSize +
        signature.oid.length + algorithm.oid.length + 2 + oidBytes, true);
    if (!block) return error(NO_MEMORY);
    const info = block + BigInt(CONTEXT_SIZE), ext = info + BigInt(INFO_SIZE), der = ext + BigInt(extBytes);
    let next = der + BigInt(bytes.length);
    function blob(at: bigint, ptr: bigint, length: number) {
        memory.set32(at, length);
        memory.set64(at + 8n, ptr);
    }
    function encoded(at: bigint, v: DerValue) { blob(at, der + BigInt(v.start), v.end - v.start); }
    function oid(at: bigint, value: string) {
        memory.set64(at, next);
        memory.bytes(next, value.length, WRITE).set(new TextEncoder().encode(value));
        next += BigInt(value.length + 1);
    }
    function algorithmId(at: bigint, v: typeof signature) {
        oid(at, v.oid);
        if (v.params) encoded(at + 8n, v.params);
    }
    function bits(at: bigint, v: DerValue) {
        blob(at, der + BigInt(v.body + 1), v.end - v.body - 1);
        memory.set32(at + 16n, bytes[v.body]);
    }
    memory.set32(block, X509_ASN_ENCODING);
    memory.set64(block + 8n, der);
    memory.set32(block + 16n, bytes.length);
    memory.set64(block + 24n, info);
    memory.set64(block + 32n, store.handle);
    memory.bytes(der, bytes.length, WRITE).set(bytes);
    memory.set32(info, cert.version);
    blob(info + 8n, next, serialSize);
    // CRYPT_INTEGER_BLOB stores the serial in little-endian order. The encoded copy stays in DER order.
    memory.bytes(next, serialSize, WRITE).set(bytes.slice(serial.body, serial.end).reverse());
    next += BigInt(serialSize);
    algorithmId(info + 24n, signature);
    encoded(info + 48n, cert.issuer);
    memory.set64(info + 64n, cert.from);
    memory.set64(info + 72n, cert.until);
    encoded(info + 80n, cert.subject);
    algorithmId(info + 96n, algorithm);
    bits(info + 120n, cert.key);
    if (cert.issuerId) bits(info + 144n, cert.issuerId);
    if (cert.subjectId) bits(info + 168n, cert.subjectId);
    memory.set32(info + 192n, extensions.length);
    if (extensions.length) memory.set64(info + 200n, ext);
    for (let i = 0; i < extensions.length; ++i) {
        const at = ext + BigInt(i * EXTENSION_SIZE), item = extensions[i];
        oid(at, item.oid);
        memory.set32(at + 8n, +item.critical);
        blob(at + 16n, der + BigInt(item.value.body), item.value.end - item.value.body);
    }
    return block;
}

// No host trust store or online path discovery is available to this provider.
// Return the end entity as an explicitly incomplete or untrusted chain.
function untrustedChain(memory: Win64Memory, heap: Win64Heap, ptr: bigint, cert: Certificate, instant: bigint): bigint {
    const chain = heap.alloc(184, true);
    if (!chain) return error(NO_MEMORY);
    const simple = chain + 80n, element = chain + 128n;
    const invalidTime = instant < cert.from || instant > cert.until ? NOT_TIME_VALID : 0;
    const status = (cert.selfIssued ? UNTRUSTED_ROOT : PARTIAL_CHAIN) | invalidTime;
    memory.set32(chain, 72);
    memory.set32(chain + 4n, status);
    memory.set32(chain + 12n, 1);
    memory.set64(chain + 16n, chain + 72n);
    memory.set64(chain + 72n, simple);
    memory.set32(simple, 40);
    memory.set32(simple + 4n, status);
    memory.set32(simple + 12n, 1);
    memory.set64(simple + 16n, chain + 120n);
    memory.set64(chain + 120n, element);
    memory.set32(element, 56);
    memory.set64(element + 8n, ptr);
    memory.set32(element + 16n, (cert.selfIssued ? UNTRUSTED_ROOT : 0) | invalidTime);
    return chain;
}

type KeyProvider = (container: string, create: boolean) => Promise<CryptoKey | undefined>;

async function containerKey(container: string, create: boolean): Promise<CryptoKey | undefined> {
    if (!globalThis.indexedDB || !globalThis.crypto?.subtle) return error(NOT_SUPPORTED);
    // Generate outside the transaction. The read and conditional insert must share
    // a single read-write transaction so two tabs cannot overwrite each other's key.
    const candidate = create ? await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false,
        ["encrypt", "decrypt"]) : undefined;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("BottleShip-local-protection", 1);
        let blocked = false;
        request.onupgradeneeded = () => request.result.createObjectStore("keys");
        request.onerror = () => reject(request.error);
        request.onblocked = () => { blocked = true; reject(new CryptoFailure(NOT_SUPPORTED)); };
        request.onsuccess = () => blocked ? request.result.close() : resolve(request.result);
    });
    try {
        return await new Promise<CryptoKey | undefined>((resolve, reject) => {
            const transaction = db.transaction("keys", create ? "readwrite" : "readonly");
            const store = transaction.objectStore("keys");
            const request = store.get(container);
            let key: CryptoKey | undefined;
            transaction.oncomplete = () => resolve(key);
            transaction.onabort = () => reject(transaction.error);
            request.onsuccess = () => {
                key = request.result ?? candidate;
                if (!request.result && candidate) store.add(candidate, container);
            };
        });
    } finally {
        db.close();
    }
}

function readBlob(memory: Win64Memory, ptr: bigint): Uint8Array<ArrayBuffer> {
    const v = memory.view(ptr, 16);
    const size = v.getUint32(0, true);
    return size ? memory.bytes(v.getBigUint64(8, true), size).slice() : new Uint8Array(0);
}

function readDescription(memory: Win64Memory, ptr: bigint): Uint8Array<ArrayBuffer> {
    if (!ptr) return new Uint8Array(0);
    for (let n = 0; n < 65536; n += 2) {
        if (!memory.view(ptr + BigInt(n), 2).getUint16(0, true)) return memory.bytes(ptr, n).slice();
    }
    return error(INVALID_PARAMETER);
}

// The browser-local format has a versioned header. Optional entropy is
// authenticated alongside it and never stored.
const ENVELOPE = Uint8Array.of(0x42, 0x53, 0x44, 1);
async function transform(key: CryptoKey, protect: boolean, input: Uint8Array<ArrayBuffer>,
                         entropy: Uint8Array<ArrayBuffer>, description: Uint8Array<ArrayBuffer>) {
    const additionalData = new Uint8Array(4 + entropy.length);
    additionalData.set(ENVELOPE);
    additionalData.set(entropy, 4);
    if (protect) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const message = new Uint8Array(4 + description.length + input.length);
        new DataView(message.buffer).setUint32(0, description.length, true);
        message.set(description, 4);
        message.set(input, 4 + description.length);
        try {
            const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, message);
            const data = new Uint8Array(16 + ciphertext.byteLength);
            data.set(ENVELOPE);
            data.set(iv, 4);
            data.set(new Uint8Array(ciphertext), 16);
            return { data, description };
        } finally {
            message.fill(0);
        }
    }
    if (input.length < 36 || !equal(input.subarray(0, 4), ENVELOPE)) return error(INVALID_DATA);
    let plain: ArrayBuffer;
    try {
        plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: input.subarray(4, 16), additionalData }, key, input.subarray(16));
    } catch (e) {
        if ((e as { name?: string })?.name === "OperationError") return error(INVALID_DATA);
        throw e;
    }
    const length = new DataView(plain).getUint32(0, true);
    if ((length & 1) || length > plain.byteLength - 4) return error(INVALID_DATA);
    return { data: new Uint8Array(plain, 4 + length), description: new Uint8Array(plain, 4, length) };
}

export function installWin64Crypt32(machine: Win64Machine, system: Pick<System, "registry">, handles: Win64Handles,
                                    heap: Win64Heap, keyProvider: KeyProvider = containerKey): void {
    const { memory } = machine;
    const contexts = new Map<bigint, Context>();
    const chains = new Map<bigint, { end: bigint; context: Context }>();
    let key: CryptoKey | undefined;
    let container: string | undefined;

    function fail(teb: bigint, code: number): number {
        memory.set32(teb + 0x68n, code);
        return 0;
    }
    function api(name: string, fn: Win64Handler) {
        machine.imports.define("crypt32.dll", name, c => {
            try { return fn(c); }
            catch (e) { return fail(c.teb, codeOf(e)); }
        });
    }
    function release(ptr: bigint, force = false): void {
        if (!ptr) return;
        const context = contexts.get(ptr);
        if (!context) return;
        if (!force && --context.refs > 0) return;
        contexts.delete(ptr);
        context.store.contexts.delete(ptr);
        heap.free(ptr);
    }

    api("CertOpenStore", c => {
        const provider = c.arg(0), flags = c.u32(3);
        if (provider !== 2n) {
            if (provider < 0x10000n) return error(CRYPT_E_NOT_FOUND);
            let name = "";
            for (let i = 0; i < 7; ++i) {
                const unit = memory.view(provider + BigInt(i), 1).getUint8(0);
                if (!unit) break;
                name += String.fromCharCode(unit);
            }
            if (name.toLowerCase() !== "memory") return error(CRYPT_E_NOT_FOUND);
        }
        if (flags & ~0x2001) return error(NOT_SUPPORTED);
        const store: Store = { handle: 0n, certificates: [], contexts: new Set() };
        store.handle = BigInt(handles.create("certStore", store, () => { store.certificates.length = 0; }));
        return store.handle;
    });
    api("CertCloseStore", c => {
        const h = c.arg(0), flags = c.u32(1);
        if (!h) return 1;
        if (flags & ~(CLOSE_FORCE | CLOSE_CHECK)) return error(INVALID_PARAMETER);
        const store = handles.data<Store>(h, "certStore") ?? error(BAD_HANDLE);
        handles.close(h);
        if (flags & CLOSE_FORCE) {
            for (const ptr of store.contexts) release(ptr, true);
        }
        if ((flags & CLOSE_CHECK) && store.contexts.size) return error(CRYPT_E_PENDING_CLOSE);
        return 1;
    });
    api("CertAddEncodedCertificateToStore", c => {
        const h = c.arg(0), encoding = c.u32(1), data = c.arg(2), size = c.u32(3);
        const disposition = c.u32(4), out = c.arg(5);
        if (out) memory.set64(out, 0n);
        const store = h ? handles.data<Store>(h, "certStore") ?? error(BAD_HANDLE)
            : { handle: 0n, certificates: [] as Certificate[], contexts: new Set<bigint>() };
        if ((encoding & 0xffff) !== X509_ASN_ENCODING) return error(INVALID_PARAMETER);
        if (disposition < ADD_NEW || disposition > ADD_ALWAYS) return error(NOT_SUPPORTED);
        if (!size) return error(ASN1_CORRUPT);
        let cert = parseCertificate(memory.bytes(data, size).slice());
        const existing = disposition === ADD_ALWAYS ? -1 : store.certificates.findIndex(other =>
            equal(other.bytes.subarray(other.issuer.start, other.issuer.end), cert.bytes.subarray(cert.issuer.start, cert.issuer.end)) &&
            equal(other.bytes.subarray(other.serial.body, other.serial.end), cert.bytes.subarray(cert.serial.body, cert.serial.end)));
        if (existing >= 0 && disposition === ADD_NEW) return error(CRYPT_E_EXISTS);
        if (existing >= 0 && disposition === ADD_USE_EXISTING) cert = store.certificates[existing];
        if (out) {
            const ptr = makeContext(memory, heap, store, cert);
            store.contexts.add(ptr);
            contexts.set(ptr, { store, certificate: cert, refs: 1 });
            memory.set64(out, ptr);
        }
        if (existing === -1) store.certificates.push(cert);
        else if (disposition === ADD_REPLACE) store.certificates[existing] = cert;
        return 1;
    });
    api("CertFreeCertificateContext", c => {
        const ptr = c.arg(0);
        if (ptr && !contexts.has(ptr)) return error(INVALID_PARAMETER);
        release(ptr);
        return 1;
    });
    api("CertGetCertificateChain", c => {
        const engine = c.arg(0), end = c.arg(1), time = c.arg(2), store = c.arg(3);
        const params = c.arg(4), flags = c.u32(5), reserved = c.arg(6), output = c.arg(7);
        memory.set64(output, 0n);
        if (engine > 1n || flags) return error(NOT_SUPPORTED);
        if (store && !handles.data<Store>(store, "certStore")) return error(BAD_HANDLE);
        if (reserved || !params || memory.u32(params) < 32) return error(INVALID_PARAMETER);
        const context = contexts.get(end) ?? error(INVALID_PARAMETER);
        const instant = time ? memory.u64(time) : fileTimeNow();
        const ptr = untrustedChain(memory, heap, end, context.certificate, instant);
        ++context.refs;
        chains.set(ptr, { end, context });
        memory.set64(output, ptr);
        return 1;
    });
    api("CertFreeCertificateChain", c => {
        const ptr = c.arg(0), chain = chains.get(ptr);
        if (chain) {
            chains.delete(ptr);
            heap.free(ptr);
            // FORCE_CLOSE can retire a context while a chain still refers to its address.
            if (contexts.get(chain.end) === chain.context) release(chain.end);
        }
    });

    function dpapi(c: Win64Call, protect: boolean) {
        const teb = c.teb, description = c.arg(1), entropyPtr = c.arg(2), output = c.arg(6);
        if (c.arg(3)) return error(INVALID_PARAMETER);
        if (c.arg(4) || c.u32(5) & ~1) return error(NOT_SUPPORTED);
        const input = readBlob(memory, c.arg(0));
        const entropy = entropyPtr ? readBlob(memory, entropyPtr) : new Uint8Array(0);
        const label = protect ? readDescription(memory, description) : new Uint8Array(0);
        const descOut = protect ? 0n : description;
        memory.bytes(output, 16, WRITE).fill(0);
        if (descOut) memory.set64(descOut, 0n);
        container ??= system.registry.serialize().gameId;
        if (!container || !globalThis.crypto?.subtle) return error(NOT_SUPPORTED);
        const id = container;

        async function run(): Promise<number> {
            let dataPtr = 0n, labelPtr = 0n;
            let result: Awaited<ReturnType<typeof transform>> | undefined;
            try {
                const selected = key ?? await keyProvider(id, protect);
                if (!selected) return fail(teb, INVALID_DATA);
                if (selected.extractable || selected.algorithm.name !== "AES-GCM") return fail(teb, NOT_SUPPORTED);
                key = selected;
                result = await transform(selected, protect, input, entropy, label);
                if (!memory.valid(output, 16, WRITE) || (descOut && !memory.valid(descOut, 8, WRITE))) return fail(teb, NOACCESS);
                dataPtr = heap.alloc(Math.max(1, result.data.length));
                if (!dataPtr) return fail(teb, NO_MEMORY);
                if (descOut) {
                    labelPtr = heap.alloc(result.description.length + 2, true);
                    if (!labelPtr) return error(NO_MEMORY);
                    memory.bytes(labelPtr, result.description.length, WRITE).set(result.description);
                    memory.set64(descOut, labelPtr);
                }
                memory.bytes(dataPtr, result.data.length, WRITE).set(result.data);
                memory.set32(output, result.data.length);
                memory.set64(output + 8n, dataPtr);
                return 1;
            } catch (e) {
                if (dataPtr) heap.free(dataPtr);
                if (labelPtr) heap.free(labelPtr);
                return fail(teb, e instanceof CryptoFailure || e instanceof Win64AccessViolation || e instanceof RangeError
                    ? codeOf(e) : NOT_SUPPORTED);
            } finally {
                if (!protect && result) {
                    result.data.fill(0);
                    result.description.fill(0);
                }
                input.fill(0);
                entropy.fill(0);
                label.fill(0);
            }
        }
        machine.suspendAsync(run());
    }
    api("CryptProtectData", c => dpapi(c, true));
    api("CryptUnprotectData", c => dpapi(c, false));
}
