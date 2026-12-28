import { describe, expect, test } from "bun:test";
import type { System } from "../../src/worker/core/system";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { installWin64Crypt32 } from "../../src/worker/wwt/win64/crypt32";
import { Win64Handles } from "../../src/worker/wwt/win64/handles";
import { Win64Heap } from "../../src/worker/wwt/win64/heap";
import { Win64Machine } from "../../src/worker/wwt/win64/machine";

const compiler = await WwtCompiler.fromBytes(await Bun.file("public/wwt-provider/wwt_abi11.wasm").arrayBuffer(), "fast");
// Public DER from a self-issued ECDSA test certificate, CN=Win64 offline test. No private key is retained.
const der = Buffer.from(
    "MIIBQjCB6qADAgECAgkA4aYQNcaC+powCgYIKoZIzj0EAwIwHTEbMBkGA1UEAxMSV2luNjQgb2ZmbGluZSB0ZXN0MB4XDTIwMDEw" +
    "MTAwMDAwMFoXDTQwMTIzMTAwMDAwMFowHTEbMBkGA1UEAxMSV2luNjQgb2ZmbGluZSB0ZXN0MFkwEwYHKoZIzj0CAQYIKoZIzj0D" +
    "AQcDQgAEccq8BCu/KwvKkfCL7OcIQeD9lYqZwChe1QUf9KSCO+boLU0SdYPB3fWn129QcRPzBGYxZdtdkfm3YRZQ+GSN46MTMBEw" +
    "DwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNHADBEAiArihVrzMFGCmXg4IE3Jt1ufvUcyhTWT4zlQnor/lEV7QIgWYz/enpa" +
    "ha5whXog5eymNBCfTknLkZCsMJKxjYmMm+s=", "base64");

type Keys = NonNullable<Parameters<typeof installWin64Crypt32>[4]>;

function harness(gameId = "app:test", keys?: Keys) {
    const machine = new Win64Machine(compiler, { guestMiB: 8, nativeMiB: 8, memory64: false });
    const { memory, call, imports } = machine;
    const handles = new Win64Handles(), heap = new Win64Heap(machine);
    const system = { registry: { serialize: () => ({ gameId }) } } as unknown as System;
    installWin64Crypt32(machine, system, handles, heap, keys);
    const stack = memory.allocate(65536) + 65536n;
    call.setGs(memory.allocate(4096));
    const input = memory.allocate(4096), out = input + 1024n, aux = out + 128n, data = aux + 128n;
    const pending: Promise<number | bigint | void>[] = [];
    machine.suspendAsync = work => { pending.push(work); };
    function api(name: string, ...args: bigint[]): Promise<bigint> {
        const mod = name === "LocalFree" ? "kernel32.dll" : "crypt32.dll";
        call.enter(machine.stop, stack, args);
        expect(imports.dispatch(call, imports.resolve(mod, name)!)).toBe(machine.stop);
        const work = pending.shift();
        if (!work) return Promise.resolve(call.reg(0));
        return work.then(value => BigInt(value ?? 0));
    }
    function blob(at: bigint, ptr: bigint, bytes: Uint8Array) {
        memory.bytes(ptr, bytes.length).set(bytes);
        memory.set32(at, bytes.length);
        memory.set64(at + 8n, ptr);
    }
    function read(at: bigint) {
        return Buffer.from(memory.bytes(memory.u64(at + 8n), memory.u32(at)));
    }
    const error = () => memory.u32(call.teb + 0x68n);
    return { memory, handles, heap, input, out, aux, data, api, error, blob, read };
}

describe("WWT Win64 Crypt32", () => {
    test("memory store owns the DER, maps aligned CERT_INFO and never trusts an unconfigured root", async () => {
        const { memory, handles, heap, input, out, aux, data, api, error } = harness();
        const store = await api("CertOpenStore", 2n, 0n, 0n, 0n, 0n);
        expect(store).not.toBe(0n);
        memory.bytes(input, der.length).set(der);
        const add = (disposition: bigint, destination: bigint) =>
            api("CertAddEncodedCertificateToStore", store, 1n, input, BigInt(der.length), disposition, destination);
        expect(await add(4n, out)).toBe(1n);
        const end = memory.u64(out), encoded = memory.u64(end + 8n), info = memory.u64(end + 24n);
        expect(memory.u32(end)).toBe(1);
        expect(memory.u32(end + 16n)).toBe(der.length);
        expect(memory.u64(end + 32n)).toBe(store);
        expect(memory.u32(info)).toBe(2);
        expect(memory.u32(info + 8n)).toBe(9);
        expect(memory.bytes(memory.u64(info + 16n), 1)[0]).toBe(0x9a);
        expect(memory.u64(info + 64n)).toBe(132223104000000000n);
        expect(memory.u32(info + 192n)).toBe(1);
        const extension = memory.u64(info + 200n);
        expect(memory.u32(extension + 8n)).toBe(1);
        expect(memory.u32(extension + 16n)).toBe(5);
        expect(await add(1n, 0n)).toBe(0n);
        expect(error()).toBe(0x80092005);
        memory.bytes(input, der.length).fill(0);
        expect(Buffer.from(memory.bytes(encoded, der.length))).toEqual(der);
        memory.set32(aux, 32);
        memory.set64(data, 133485408000000000n);
        expect(await api("CertGetCertificateChain", 0n, end, data, store, aux, 0n, 0n, out)).toBe(1n);
        const chain = memory.u64(out);
        expect(memory.u32(chain)).toBe(72);
        expect(memory.u32(chain + 4n)).toBe(0x20);
        expect(memory.u32(chain + 12n)).toBe(1);
        const simple = memory.u64(memory.u64(chain + 16n));
        const element = memory.u64(memory.u64(simple + 16n));
        expect(memory.u64(element + 8n)).toBe(end);
        expect(await api("CertFreeCertificateContext", end)).toBe(1n);
        expect(await api("CertCloseStore", store, 2n)).toBe(0n);
        expect(error()).toBe(0x8009200f);
        expect(handles.count).toBe(0);
        expect(heap.snapshot().blocks).toBe(2);
        await api("CertFreeCertificateChain", chain);
        expect(heap.snapshot().blocks).toBe(0);
    });

    test("an expired end entity without an issuer has both time and partial-chain errors", async () => {
        const leaf = Buffer.from(
            "MIIBIjCByaADAgECAgQBAgMEMAoGCCqGSM49BAMCMB4xHDAaBgNVBAMTE09mZmxpbmUgdGVzdCBpc3N1ZXIwHhcNMTIwMTAxMDAw" +
            "MDAwWhcNMTQwMTAxMDAwMDAwWjAVMRMwEQYDVQQDEwpXaW42NCBsZWFmMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEV6s+cB4k" +
            "MXBp93y14/d5F21QZzfmzS61t7+zL3S/rSdVl/3OM/luirayMEFl1yizObwkFnG77Kyi7I45u5pfUjAKBggqhkjOPQQDAgNIADBF" +
            "AiEAj6Pq3XW4dCDIaie2lJsoYIdd7YLTTKtxYnXS1enHjQoCIFwjTIyEovmxm/8MNtuTI1togB1oxTJB6VDGW1+zYHgE", "base64");
        const { memory, heap, input, out, aux, data, api } = harness();
        memory.bytes(input, leaf.length).set(leaf);
        expect(await api("CertAddEncodedCertificateToStore", 0n, 1n, input, BigInt(leaf.length), 4n, out)).toBe(1n);
        const cert = memory.u64(out);
        memory.set32(aux, 32);
        memory.set64(data, 133485408000000000n);
        expect(await api("CertGetCertificateChain", 0n, cert, data, 0n, aux, 0n, 0n, out)).toBe(1n);
        const chain = memory.u64(out);
        expect(memory.u32(chain + 4n)).toBe(0x10001);
        await api("CertFreeCertificateChain", chain);
        expect(await api("CertFreeCertificateContext", cert)).toBe(1n);
        expect(heap.snapshot().blocks).toBe(0);
    });

    test("a chain left by a forced store close does not release a replacement context", async () => {
        const { memory, heap, input, out, aux, api } = harness();
        memory.bytes(input, der.length).set(der);
        const store = await api("CertOpenStore", 2n, 0n, 0n, 0n, 0n);
        const add = (handle: bigint) =>
            api("CertAddEncodedCertificateToStore", handle, 1n, input, BigInt(der.length), 4n, out);
        expect(await add(store)).toBe(1n);
        memory.set32(aux, 32);
        expect(await api("CertGetCertificateChain", 0n, memory.u64(out), 0n, store, aux, 0n, 0n, out)).toBe(1n);
        const chain = memory.u64(out);
        expect(await api("CertCloseStore", store, 1n)).toBe(1n);
        expect(await add(0n)).toBe(1n);
        const current = memory.u64(out);
        await api("CertFreeCertificateChain", chain);
        expect(await api("CertFreeCertificateContext", current)).toBe(1n);
        expect(heap.snapshot().blocks).toBe(0);
    });

    test("unknown providers, malformed DER and invalid handles fail without publishing a context", async () => {
        const { memory, heap, input, out, api, error } = harness();
        expect(await api("CertOpenStore", 9n, 0n, 0n, 0n, 0n)).toBe(0n);
        expect(error()).toBe(0x80092004);
        const store = await api("CertOpenStore", 2n, 0n, 0n, 0n, 0n);
        for (const malformed of [der.subarray(0, der.length - 1), Buffer.of(0x30, 0x80, 0, 0),
                                 Buffer.of(0x30, 2, 0x30, 0), Buffer.concat([der, Buffer.of(0)])]) {
            memory.bytes(input, malformed.length).set(malformed);
            memory.set64(out, 123n);
            expect(await api("CertAddEncodedCertificateToStore", store, 1n, input, BigInt(malformed.length), 4n, out)).toBe(0n);
            expect(error()).toBe(0x80093103);
            expect(memory.u64(out)).toBe(0n);
        }
        expect(heap.snapshot().blocks).toBe(0);
        expect(await api("CertCloseStore", store, 0n)).toBe(1n);
        expect(await api("CertCloseStore", store, 0n)).toBe(0n);
        expect(error()).toBe(6);
    });

    test("protected blobs round-trip through a fresh process and LocalFree, binding data to container and entropy", async () => {
        const storage = new Map<string, CryptoKey>();
        const keys: Keys = async (container, create) => {
            if (create && !storage.has(container)) {
                storage.set(container, await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]));
            }
            return storage.get(container);
        };
        const bytes = Buffer.from("local account option"), entropy = Buffer.from("optional entropy");
        const name = Buffer.from("Данные\0", "utf16le");
        const a = harness("app:first", keys);
        a.blob(a.input, a.data, bytes);
        a.blob(a.aux, a.data + 128n, entropy);
        a.memory.bytes(a.data + 256n, name.length).set(name);
        expect(await a.api("CryptProtectData", a.input, a.data + 256n, a.aux, 0n, 0n, 1n, a.out)).toBe(1n);
        expect(storage.get("app:first")?.extractable).toBe(false);
        const sealed = a.read(a.out);
        expect(sealed.includes(bytes)).toBe(false);
        expect(await a.api("LocalFree", a.memory.u64(a.out + 8n))).toBe(0n);
        expect(a.heap.snapshot().blocks).toBe(0);

        const b = harness("app:first", keys);
        b.blob(b.input, b.data, sealed);
        b.blob(b.aux, b.data + 128n, entropy);
        const label = b.out + 64n;
        const unprotect = () => b.api("CryptUnprotectData", b.input, label, b.aux, 0n, 0n, 0n, b.out);
        expect(await unprotect()).toBe(1n);
        expect(b.read(b.out)).toEqual(bytes);
        expect(Buffer.from(b.memory.bytes(b.memory.u64(label), name.length))).toEqual(name);
        expect(await b.api("LocalFree", b.memory.u64(b.out + 8n))).toBe(0n);
        expect(await b.api("LocalFree", b.memory.u64(label))).toBe(0n);
        b.blob(b.aux, b.data + 128n, Buffer.from("other"));
        expect(await unprotect()).toBe(0n);
        expect(b.error()).toBe(13);
        expect(b.memory.u64(b.out + 8n)).toBe(0n);
        expect(b.memory.u64(label)).toBe(0n);
        b.blob(b.aux, b.data + 128n, entropy);
        b.memory.bytes(b.data, sealed.length)[sealed.length - 1] ^= 1;
        expect(await unprotect()).toBe(0n);
        expect(b.error()).toBe(13);
        expect(b.heap.snapshot().blocks).toBe(0);

        const other = harness("app:second", keys);
        other.blob(other.input, other.data, sealed);
        other.blob(other.aux, other.data + 128n, entropy);
        expect(await other.api("CryptUnprotectData", other.input, 0n, other.aux, 0n, 0n, 0n, other.out)).toBe(0n);
        expect(other.error()).toBe(13);
        expect(storage.size).toBe(1);
    });

    test("unavailable secure storage fails without returning input or generating a transient substitute", async () => {
        const h = harness("app:denied", async () => { throw new Error("storage denied"); });
        h.blob(h.input, h.data, Buffer.from("private"));
        expect(await h.api("CryptProtectData", h.input, 0n, 0n, 0n, 0n, 0n, h.out)).toBe(0n);
        expect(h.error()).toBe(50);
        expect(h.memory.u32(h.out)).toBe(0);
        expect(h.memory.u64(h.out + 8n)).toBe(0n);
        expect(h.heap.snapshot().blocks).toBe(0);
    });
});
