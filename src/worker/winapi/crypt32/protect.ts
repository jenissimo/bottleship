/**
 * CryptProtectData and CryptUnprotectData, for both ABIs. The keys are in the database of the browser, one for
 * each game, and nobody can read them there. https://learn.microsoft.com/en-us/windows/win32/api/dpapi/
 */
import { dataAt, encodeText, readText, type SharedExport, type SharedExports } from "../guest";
import {
    BLOB, cryptCall, CryptFailure, ERROR_INVALID_DATA, ERROR_INVALID_PARAMETER, ERROR_NOACCESS, ERROR_NOT_ENOUGH_MEMORY, ERROR_NOT_SUPPORTED,
    NTE_BAD_KEY_STATE, readBlob, reject, type CryptGuest,
} from "./crypt-guest";
import { sameBytes } from "./der";

type Bytes = Uint8Array<ArrayBuffer>;

async function keyOf(container: string, create: boolean): Promise<CryptoKey> {
    if (!globalThis.indexedDB || !globalThis.crypto?.subtle) return reject(ERROR_NOT_SUPPORTED);
    // A key is made before the transaction, which would end while it waits. It is looked for and added
    // in the same one, so that two tabs cannot overwrite the key of each other.
    const candidate = create ? await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]) : undefined;
    const database = await new Promise<IDBDatabase>((resolve, fail) => {
        const request = indexedDB.open("BottleShip-local-protection", 1);
        let blocked = false;
        request.onupgradeneeded = () => { request.result.createObjectStore("keys"); };
        request.onerror = () => fail(request.error);
        request.onblocked = () => { blocked = true; fail(new CryptFailure(ERROR_NOT_SUPPORTED)); };
        request.onsuccess = () => blocked ? request.result.close() : resolve(request.result);
    });
    try {
        return await new Promise<CryptoKey | undefined>((resolve, fail) => {
            const transaction = database.transaction("keys", create ? "readwrite" : "readonly"), store = transaction.objectStore("keys");
            const request = store.get(container);
            let key: CryptoKey | undefined;
            transaction.oncomplete = () => resolve(key);
            transaction.onabort = () => fail(transaction.error);
            request.onsuccess = () => {
                key = request.result ?? candidate;
                if (!request.result && candidate) store.add(candidate, container);
            };
        }) ?? reject(NTE_BAD_KEY_STATE);
    } finally {
        database.close();
    }
}

// What is protected starts with a mark and its version. Then come the initialization vector and the ciphertext of
// the length of the description, the description without its zero and the data. The entropy is not in it.
const MARK = Uint8Array.of(0x42, 0x53, 0x44, 1), IV_BYTES = 12, HEADER = MARK.length + IV_BYTES, TAG_BYTES = 16;

function parameters(iv: Bytes, entropy: Uint8Array): AesGcmParams {
    const additionalData = new Uint8Array(MARK.length + entropy.length);
    additionalData.set(MARK);
    additionalData.set(entropy, MARK.length);
    return { name: "AES-GCM", iv, additionalData };
}

interface Opened { readonly data: Uint8Array; readonly description: Uint8Array }

async function seal(container: string, { data, description }: Opened, entropy: Uint8Array): Promise<Opened> {
    const key = await keyOf(container, true), iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const message = new Uint8Array(4 + description.length + data.length);
    new DataView(message.buffer).setUint32(0, description.length, true);
    message.set(description, 4);
    message.set(data, 4 + description.length);
    const ciphertext = await crypto.subtle.encrypt(parameters(iv, entropy), key, message), sealed = new Uint8Array(HEADER + ciphertext.byteLength);
    sealed.set(MARK);
    sealed.set(iv, MARK.length);
    sealed.set(new Uint8Array(ciphertext), HEADER);
    return { data: sealed, description: new Uint8Array(0) };
}

async function open(container: string, sealed: Bytes, entropy: Uint8Array): Promise<Opened> {
    const key = await keyOf(container, false);
    let message: ArrayBuffer;
    try {
        message = await crypto.subtle.decrypt(parameters(sealed.slice(MARK.length, HEADER), entropy), key, sealed.subarray(HEADER));
    } catch (error) {
        if ((error as { name?: string } | null)?.name === "OperationError") return reject(ERROR_INVALID_DATA);
        throw error;
    }
    const length = new DataView(message).getUint32(0, true);
    if (length > message.byteLength - 4) return reject(ERROR_INVALID_DATA);
    return { data: new Uint8Array(message, 4 + length), description: new Uint8Array(message, 4, length) };
}

const isSealed = (data: Uint8Array): boolean => data.length >= HEADER + 4 + TAG_BYTES && sameBytes(data.subarray(0, MARK.length), MARK);

const LOCAL_SYSTEM = 0x20000000;

/** `text` is what the data is called. On the way back it is where a pointer to that goes. */
const transforming = (protect: boolean): SharedExport<CryptGuest> => cryptCall("pppppup:u", (guest, input, text, extra, _reserved, prompt, flags, output) => {
    const { memory, container } = guest, blob = BLOB[memory.pointerSize];
    if (!input || !output || !memory.pointer(input + blob.data) || flags & LOCAL_SYSTEM) reject(ERROR_INVALID_PARAMETER);
    const data = readBlob(memory, input), entropy = extra ? readBlob(memory, extra) : new Uint8Array(0);
    if (!protect && !isSealed(data)) reject(ERROR_INVALID_PARAMETER);
    // The flags of CRYPTPROTECT_PROMPTSTRUCT tell when the user is to be asked.
    if (prompt && memory.u32(prompt + 4)) reject(ERROR_NOT_SUPPORTED);
    const description = encodeText(protect && text ? readText(memory, text, true) ?? reject(ERROR_INVALID_PARAMETER) : "", true).subarray(0, -2);
    const nameOut = protect ? 0 : text;
    const store = (length: number, address: number, name: number): void => {
        if (!memory.writable(output, blob.size) || (nameOut && !memory.writable(nameOut, memory.pointerSize))) reject(ERROR_NOACCESS);
        memory.setU32(output + blob.length, length);
        memory.setPointer(output + blob.data, address);
        if (nameOut) memory.setPointer(nameOut, name);
    };
    store(0, 0, 0);
    if (!container) return reject(ERROR_NOT_SUPPORTED);

    const report = guest.kernel.captureLastError();
    const work = (protect ? seal(container, { data, description }, entropy) : open(container, data, entropy))
        .catch(error => error instanceof CryptFailure ? error.code : ERROR_NOT_SUPPORTED);
    return guest.finishLater(work, result => {
        const given: number[] = [];
        const give = (bytes: Uint8Array, more: number): number => {
            const address = guest.allocate(bytes.length + more) || reject(ERROR_NOT_ENOUGH_MEMORY);
            given.push(address);
            dataAt(memory, address, bytes.length).set(bytes);
            return address;
        };
        try {
            if (typeof result === "number") return reject(result);
            const address = give(result.data, 0), name = nameOut && give(result.description, 2);
            store(result.data.length, address, name);
            return 1;
        } catch (error) {
            if (!(error instanceof CryptFailure)) throw error;
            for (const address of given) guest.free(address);
            report(error.code);
            return 0;
        }
    });
});

export const PROTECTION_EXPORTS: SharedExports<CryptGuest> = { CryptProtectData: transforming(true), CryptUnprotectData: transforming(false) };
