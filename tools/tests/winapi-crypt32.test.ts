/**
 * Certificate stores in memory and protected data for both ABIs. The expected values are those of Windows 11.
 * https://learn.microsoft.com/en-us/windows/win32/api/wincrypt/
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { System } from "../../src/worker/core/system";
import { guestRigs, type GuestRig } from "./helpers/both-abis";

// Certificates made for these tests. Nobody has kept a private key.
/** Of itself, for "Win64 offline test", from 2020 to 2040. */
const ROOT = Buffer.from(
    "MIIBQjCB6qADAgECAgkA4aYQNcaC+powCgYIKoZIzj0EAwIwHTEbMBkGA1UEAxMSV2luNjQgb2ZmbGluZSB0ZXN0MB4XDTIwMDEw" +
    "MTAwMDAwMFoXDTQwMTIzMTAwMDAwMFowHTEbMBkGA1UEAxMSV2luNjQgb2ZmbGluZSB0ZXN0MFkwEwYHKoZIzj0CAQYIKoZIzj0D" +
    "AQcDQgAEccq8BCu/KwvKkfCL7OcIQeD9lYqZwChe1QUf9KSCO+boLU0SdYPB3fWn129QcRPzBGYxZdtdkfm3YRZQ+GSN46MTMBEw" +
    "DwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNHADBEAiArihVrzMFGCmXg4IE3Jt1ufvUcyhTWT4zlQnor/lEV7QIgWYz/enpa" +
    "ha5whXog5eymNBCfTknLkZCsMJKxjYmMm+s=", "base64");
/** Of "Offline test issuer" for "Win64 leaf", from 2012 to 2014. */
const LEAF = Buffer.from(
    "MIIBIjCByaADAgECAgQBAgMEMAoGCCqGSM49BAMCMB4xHDAaBgNVBAMTE09mZmxpbmUgdGVzdCBpc3N1ZXIwHhcNMTIwMTAxMDAw" +
    "MDAwWhcNMTQwMTAxMDAwMDAwWjAVMRMwEQYDVQQDEwpXaW42NCBsZWFmMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEV6s+cB4k" +
    "MXBp93y14/d5F21QZzfmzS61t7+zL3S/rSdVl/3OM/luirayMEFl1yizObwkFnG77Kyi7I45u5pfUjAKBggqhkjOPQQDAgNIADBF" +
    "AiEAj6Pq3XW4dCDIaie2lJsoYIdd7YLTTKtxYnXS1enHjQoCIFwjTIyEovmxm/8MNtuTI1togB1oxTJB6VDGW1+zYHgE", "base64");
const fileTime = (year: number, month: number, day: number) => BigInt(Date.UTC(year, month - 1, day) + 11_644_473_600_000) * 10_000n;
const FROM_2020 = fileTime(2020, 1, 1), UNTIL_2040 = fileTime(2040, 12, 31);

const element = (tag: number, ...content: (Uint8Array | string)[]): Buffer => {
    const body = Buffer.concat(content.map(part => Buffer.from(part)));
    return Buffer.concat([Buffer.from(body.length < 128 ? [tag, body.length] : body.length < 256 ? [tag, 0x81, body.length] : [tag, 0x82, body.length >> 8, body.length & 255]), body]);
};
const OIDS = { CN: [0x55, 4, 3], O: [0x55, 4, 10], C: [0x55, 4, 6], other: [0x55, 4, 60], email: [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 9, 1], alternative: [0x55, 0x1d, 0x11] };
const attribute = (key: keyof typeof OIDS, text: string) => element(0x30, element(6, Buffer.from(OIDS[key])), element(12, text));
/** A name, with the attributes of each of its parts. */
const nameOf = (...parts: Uint8Array[][]) => element(0x30, ...parts.map(attributes => element(0x31, ...attributes)));
/** A certificate with these encodings of its names. */
function certificate({ subject, serial = 1, from = "200101000000Z", extensions }: { subject: Uint8Array; serial?: number; from?: string; extensions?: Uint8Array }): Buffer {
    const algorithm = element(0x30, element(6, Buffer.of(0x2a, 3))), key = element(3, Buffer.of(0, 1));
    const signed = element(0x30, element(0xa0, element(2, Buffer.of(2))), element(2, Buffer.of(serial)), algorithm, element(0x30), element(0x30, element(23, from), element(23, "300101000000Z")),
        subject, element(0x30, algorithm, key), ...extensions ? [element(0xa3, element(0x30, extensions))] : []);
    return element(0x30, signed, algorithm, key);
}

const ADD_NEW = 1, ADD_USE_EXISTING = 2, ADD_REPLACE = 3, ADD_ALWAYS = 4, ADD_NEWER = 6;
const FIND_SHA1 = 0x10000, FIND_SUBJECT_NAME = 0x20007, FIND_ISSUER_NAME = 0x20004, FIND_SUBJECT_A = 0x70007, FIND_SUBJECT_W = 0x80007, FIND_ISSUER_W = 0x80004,
    FIND_SUBJECT_CERT = 0xb0000, FIND_ISSUER_OF = 0xc0000, FIND_EXISTING = 0xd0000;
const NOT_FOUND = 0x80092004, EXISTS = 0x80092005, PENDING_CLOSE = 0x8009200f, NO_MATCH = 0x80092009, INVALID = 0x80070057;

describe.each(guestRigs())("certificates, %s", (abi, create) => {
    let rig: GuestRig, size: number, out: number, free: number;
    beforeEach(() => {
        rig = create();
        size = rig.memory.pointerSize;
        out = rig.data(16);
        free = rig.blocks;
    });

    const text = (value: string, wide = false) => rig.data(Buffer.from(value + "\0", wide ? "utf16le" : "latin1"));
    const bytes = (address: number, length: number) => Buffer.from(rig.memory.bytes(address, length));
    const blob = (address: number) => bytes(rig.memory.pointer(address + size), rig.memory.u32(address));
    const string = (address: number) => bytes(address, 80).toString("latin1").split("\0")[0];
    const large = (address: number) => rig.memory.data().getBigUint64(address, true);
    const setBlob = (content: Uint8Array) => {
        const at = rig.data(2 * size);
        rig.memory.setU32(at, content.length);
        rig.memory.setPointer(at + size, rig.data(content));
        return at;
    };
    /** The error of a call that gives 0, otherwise its result. */
    const ask = (name: string, ...args: number[]): number | { error: number } => {
        rig.kernel.setLastError(0);
        return rig.pointer(name, ...args) || { error: rig.lastError() };
    };
    const openStore = () => rig.pointer("CertOpenStore", 2, 0, 0, 0, 0);
    const adding = (store: number, der: Uint8Array, disposition = ADD_ALWAYS, encoding = 1) =>
        ask("CertAddEncodedCertificateToStore", store, encoding, rig.data(der), der.length, disposition, out);
    const add = (store: number, der: Uint8Array, disposition = ADD_ALWAYS): number => {
        expect(adding(store, der, disposition)).toBe(1);
        return rig.memory.pointer(out);
    };
    const release = (context: number) => { expect(rig.call("CertFreeCertificateContext", context)).toBe(1); };
    const contents = (store: number) => {
        const found: number[] = [];
        for (let context = 0; (context = rig.pointer("CertEnumCertificatesInStore", store, context)) !== 0;) found.push(context);
        expect(rig.lastError()).toBe(NOT_FOUND);
        return found;
    };

    test("a context has the certificate and what is in it", () => {
        const store = openStore(), context = add(store, ROOT), { memory } = rig, info = memory.pointer(context + 3 * size);
        expect([memory.u32(context), memory.u32(context + 2 * size), memory.pointer(context + 4 * size)]).toEqual([1, ROOT.length, store]);
        expect(bytes(memory.pointer(context + size), ROOT.length)).toEqual(ROOT);
        // The members of CERT_INFO in units of a pointer, and the two times between them.
        const at = (slots: number) => info + slots * size + (slots >= 8 ? 16 : 0);
        expect(memory.u32(at(0))).toBe(2);
        expect(blob(at(1))).toEqual(Buffer.from("9afa82c63510a6e100", "hex"));
        expect(string(memory.pointer(at(3)))).toBe("1.2.840.10045.4.3.2");
        expect(memory.u32(at(4))).toBe(0);
        const name = blob(at(6));
        expect(name.subarray(-18).toString()).toBe("Win64 offline test");
        expect([large(info + 8 * size), large(info + 8 * size + 8)]).toEqual([FROM_2020, UNTIL_2040]);
        expect(blob(at(8))).toEqual(name);
        expect(string(memory.pointer(at(10)))).toBe("1.2.840.10045.2.1");
        expect(blob(at(11))).toEqual(Buffer.from("06082a8648ce3d030107", "hex"));
        expect([memory.u32(at(13)), memory.bytes(memory.pointer(at(14)), 1)[0], memory.u32(at(15))]).toEqual([65, 4, 0]);
        expect([memory.pointer(at(17)), memory.pointer(at(20)), memory.u32(at(22))]).toEqual([0, 0, 1]);
        const extension = memory.pointer(at(23));
        expect([string(memory.pointer(extension)), memory.u32(extension + size), blob(extension + 2 * size).toString("hex")]).toEqual(["2.5.29.19", 1, "30030101ff"]);
        release(context);
        expect(rig.call("CertCloseStore", store, 2)).toBe(1);
        expect(rig.blocks).toBe(free);
    });

    test("a store is opened by the number or the name of its provider", () => {
        for (const provider of [2, text("Memory"), text("memory")]) expect(rig.call("CertCloseStore", ask("CertOpenStore", provider, 0, 0, 0x2001, 0) as number, 0)).toBe(1);
        expect([0, 9, 99, text("System")].map(provider => ask("CertOpenStore", provider, 0, 0, 0, 0))).toEqual(Array(4).fill({ error: 2 }));
        expect(ask("CertOpenStore", 2, 0, 0, 0x10, 0)).toEqual({ error: 0x78 });
        expect(ask("CertCloseStore", 0, 0)).toBe(1);
        expect(rig.blocks).toBe(free);
    });

    test("what happens to a certificate that is there already", () => {
        const store = openStore(), first = add(store, ROOT, ADD_NEW);
        expect(adding(store, ROOT, ADD_NEW)).toEqual({ error: EXISTS });
        expect(rig.memory.pointer(out)).toBe(0);
        expect(adding(store, ROOT, ADD_NEWER)).toEqual({ error: EXISTS });
        expect(add(store, ROOT, ADD_USE_EXISTING)).toBe(first);
        const leaf = add(store, LEAF), second = add(store, ROOT, ADD_REPLACE);
        expect(second).not.toBe(first);
        expect(contents(store)).toEqual([second, leaf]);
        // Who has it can still use it, and it knows where it was.
        expect([rig.memory.u32(first), rig.memory.pointer(first + 4 * size)]).toEqual([1, store]);
        // The end of a list for one that is in it no more.
        expect(ask("CertEnumCertificatesInStore", store, first)).toEqual({ error: NOT_FOUND });
        const third = add(store, ROOT);
        expect(contents(store)).toEqual([third, second, leaf]);
        for (const context of [first, second, leaf, third]) release(context);
        expect(rig.call("CertCloseStore", store, 2)).toBe(1);
        expect(rig.blocks).toBe(free);
    });

    test("a newer certificate with the same number takes the place of an older one", () => {
        const subject = element(0x30), store = openStore(), old = add(store, certificate({ subject })), later = certificate({ subject, from: "210101000000Z" });
        const newer = add(store, later, ADD_NEWER), other = add(store, certificate({ subject, serial: 2 }), ADD_NEW);
        expect(contents(store)).toEqual([other, newer]);
        for (const context of [old, newer, other]) release(context);
        expect(rig.call("CertCloseStore", store, 2)).toBe(1);
    });

    test("what is no certificate is refused, and what follows one is left out", () => {
        const store = openStore(), context = add(store, Buffer.concat([ROOT, Buffer.of(1, 2)]));
        expect(rig.memory.u32(context + 2 * size)).toBe(ROOT.length);
        const damaged = (at: number, value: number) => Buffer.from(ROOT.map((byte, i) => i === at ? value : byte));
        const refusals: [Uint8Array, number][] = [
            [ROOT.subarray(0, -1), 0x80093102], [Buffer.of(0x30, 2, 0x30, 0), 0x8009310b], [damaged(7, 0x31), 0x8009310b],
            [damaged(ROOT.indexOf("200101000000Z"), 0x41), 0x80092002],
        ];
        for (const [der, error] of refusals) {
            rig.memory.setPointer(out, 123);
            expect(adding(store, der)).toEqual({ error });
            expect(rig.memory.pointer(out)).toBe(0);
        }
        expect(ask("CertAddEncodedCertificateToStore", store, 1, 0, 0, ADD_ALWAYS, out)).toEqual({ error: 0x80093102 });
        expect(ask("CertAddEncodedCertificateToStore", store, 1, 0, 9, ADD_ALWAYS, out)).toEqual({ error: 0xc0000005 });
        expect([0, 2].map(encoding => adding(store, ROOT, ADD_ALWAYS, encoding))).toEqual([{ error: INVALID }, { error: 2 }]);
        expect([0, 8].map(disposition => adding(store, ROOT, disposition))).toEqual([{ error: INVALID }, { error: INVALID }]);
        // Both forms of a message are fine as well.
        expect(adding(store, ROOT, ADD_USE_EXISTING, 0x10001)).toBe(1);
        expect(contents(store)).toEqual([context]);
    });

    test("a certificate is found by what is in it", () => {
        const store = openStore(), root = add(store, ROOT), leaf = add(store, LEAF);
        const find = (type: number, parameter = 0, encoding = 1, previous = 0) => {
            const found = ask("CertFindCertificateInStore", store, encoding, 0, type, parameter, previous);
            if (typeof found !== "number") return found.error;
            release(found);
            return found === root ? "root" : found === leaf ? "leaf" : "another";
        };
        const info = (context: number) => rig.memory.pointer(context + 3 * size);
        expect([find(0), find(0, 0, 0)]).toEqual(["leaf", "leaf"]);
        expect([find(FIND_SUBJECT_W, text("OFFLINE", true)), find(FIND_SUBJECT_A, text("64 leaf")), find(FIND_ISSUER_W, text("issuer", true))]).toEqual(["root", "leaf", "leaf"]);
        expect([find(FIND_SUBJECT_W), find(FIND_SUBJECT_W, text("CN=Win64 leaf", true)), find(FIND_SUBJECT_W, text("leaf", true), 0)]).toEqual(["leaf", NOT_FOUND, NOT_FOUND]);
        const hash = Buffer.from(new Bun.CryptoHasher("sha1").update(ROOT).digest());
        expect([find(FIND_SHA1, setBlob(hash)), find(FIND_SHA1, setBlob(hash.subarray(1)))]).toEqual(["root", NOT_FOUND]);
        // Issuer and subject behind the serial number, and the times.
        const issuer = info(leaf) + 6 * size, subject = info(leaf) + 8 * size + 16;
        expect([find(FIND_SUBJECT_NAME, subject), find(FIND_ISSUER_NAME, issuer), find(FIND_SUBJECT_NAME, issuer)]).toEqual(["leaf", "leaf", NOT_FOUND]);
        expect([find(FIND_SUBJECT_CERT, info(root)), find(FIND_SUBJECT_CERT, info(root), 0)]).toEqual(["root", NOT_FOUND]);
        expect([find(FIND_ISSUER_OF, root), find(FIND_ISSUER_OF, leaf), find(FIND_EXISTING, root)]).toEqual(["root", NOT_FOUND, "root"]);
        expect(find(0x7fff0000)).toBe(NOT_FOUND);
        // The search goes on behind the last one, which it releases.
        expect(rig.pointer("CertDuplicateCertificateContext", leaf)).toBe(leaf);
        expect([find(0, 0, 1, leaf), find(FIND_SUBJECT_A, text("leaf"), 1, leaf)]).toEqual(["root", NOT_FOUND]);
        release(root);
        expect(rig.call("CertCloseStore", store, 2)).toBe(1);
        expect(rig.blocks).toBe(free);
    });

    test("names as text", () => {
        const room = rig.data(200), store = openStore(), context = add(store, LEAF);
        const name = (of: number, type: number, { flags = 0, parameter = 0, capacity = 80, wide = true } = {}) => {
            const length = rig.call("CertGetNameString" + (wide ? "W" : "A"), of, type, flags, parameter, room, capacity);
            return bytes(room, (length - 1) * (wide ? 2 : 1)).toString(wide ? "utf16le" : "latin1");
        };
        const format = (value: number) => rig.data(new Uint8Array(new Uint32Array([value]).buffer));
        expect([1, 2, 3, 4, 5, 6, 7, 8, 0].map(type => name(context, type, { parameter: type === 3 ? text("2.5.4.3") : 0 })))
            .toEqual(["", ...Array(5).fill("Win64 leaf"), "", "", ""]);
        expect([name(context, 4, { flags: 1 }), name(context, 2, { parameter: format(3) }), name(context, 3, { parameter: text("2.5.4.10") })])
            .toEqual(["Offline test issuer", "CN=Win64 leaf", ""]);
        // Too long for its room: UTF-16 is cut, ANSI is not given at all.
        expect([name(context, 4, { capacity: 6 }), name(context, 4, { capacity: 6, wide: false }), name(context, 4, { wide: false })]).toEqual(["Win64", "", "Win64 leaf"]);
        expect(rig.call("CertGetNameStringW", context, 4, 0, 0, 0, 0)).toBe(11);
        expect(rig.call("CertGetNameStringA", context, 4, 0, 0, room, 0)).toBe(11);

        const subject = nameOf([attribute("C", "DE")], [attribute("O", "One, \"Two\""), attribute("other", "x")], [attribute("CN", "me")]);
        const names = element(0x30, element(0x81, "me@example.com"), element(0x82, "example.com"), element(0x86, "https://example.com"));
        const extensions = element(0x30, element(6, Buffer.from(OIDS.alternative)), element(4, names)), other = add(store, certificate({ subject, extensions }));
        expect([1, 4, 6, 7].map(type => name(other, type))).toEqual(["me@example.com", "me", "example.com", "https://example.com"]);
        expect([1, 2, 3, 3 | 0x2000000, 3 | 0x70000000].map(kind => name(other, 2, { parameter: format(kind) }))).toEqual([
            "DE, \"One, \"\"Two\"\"\" + x, me", "2.5.4.6=DE, 2.5.4.10=\"One, \"\"Two\"\"\" + 2.5.4.60=x, 2.5.4.3=me",
            "C=DE, O=\"One, \"\"Two\"\"\" + OID.2.5.4.60=x, CN=me", "CN=me, O=\"One, \"\"Two\"\"\" + OID.2.5.4.60=x, C=DE",
            "C=DE; O=One, \"Two\" OID.2.5.4.60=x; CN=me",
        ]);
        // What a certificate without a common name is called.
        const [C, O, x, y] = [attribute("C", "DE"), attribute("O", "one"), attribute("other", "x"), attribute("other", "y")], email = attribute("email", "a@b");
        const called = [nameOf([email], [O], [attribute("O", "two")], [C]), nameOf([email], [C]), nameOf([C, x], [y, C]), nameOf()]
            .map((subject, serial) => add(store, certificate({ subject, serial, extensions })));
        expect(called.map(context => [4, 3, 1].map(type => name(context, type)))).toEqual([
            ["two", "DE", "me@example.com"], ["a@b", "DE", "me@example.com"], ["y", "y", "me@example.com"], ["me@example.com", "", "me@example.com"],
        ]);
    });

    test("a chain is the certificate alone, without trust or without its issuer", () => {
        const store = openStore(), parameters = rig.data([32, ...Array(31).fill(0)]), instant = rig.data(8), { memory } = rig;
        const chainOf = (context: number, time: bigint, flags = 0) => {
            rig.memory.data().setBigUint64(instant, time, true);
            expect(ask("CertGetCertificateChain", 0, context, instant, store, parameters, flags, 0, out)).toBe(1);
            const chain = memory.pointer(out), listOf = (at: number) => memory.pointer(memory.pointer(at + 16));
            const simple = listOf(chain), last = listOf(simple), status = last + 2 * size;
            expect([memory.u32(chain), memory.u32(chain + 12), memory.u32(simple), memory.u32(simple + 12), memory.u32(last)]).toEqual(size === 4 ? [56, 1, 32, 1, 32] : [72, 1, 40, 1, 56]);
            expect(memory.pointer(last + size)).toBe(context);
            const usage = memory.pointer(status + 8 + size);
            const told = [memory.u32(chain + 4), memory.u32(chain + 8), memory.u32(simple + 4), memory.u32(simple + 8), memory.u32(status), memory.u32(status + 4)];
            rig.call("CertFreeCertificateChain", chain);
            return [...told, usage ? "none" : "any"];
        };
        const root = add(store, ROOT), leaf = add(store, LEAF);
        expect(chainOf(root, FROM_2020)).toEqual([0x20, 0x100, 0x20, 0x100, 0x20, 0x10c, "any"]);
        expect(chainOf(root, FROM_2020 - 1n, 0x20000000)).toEqual([0x21, 0x100, 0x21, 0x100, 0x21, 0x10c, "any"]);
        expect(chainOf(leaf, FROM_2020)).toEqual([0x10001, 0, 0x10001, 0, 1, 4, "none"]);
        expect(chainOf(leaf, FROM_2020, 0x20000000)).toEqual([0x1010041, 0, 0x1010041, 0, 0x1000041, 4, "none"]);
        for (const [given, reserved] of [[0, 0], [parameters, 1]] as const) {
            expect(ask("CertGetCertificateChain", 0, root, 0, store, given, 0, reserved, out)).toEqual({ error: INVALID });
        }
        for (const context of [root, leaf]) release(context);
        expect(rig.call("CertCloseStore", store, 2)).toBe(1);
        expect(rig.blocks).toBe(free);
    });

    test("a store that is closed stays in the certificates that are in use", () => {
        const store = openStore(), context = add(store, ROOT), chained = add(store, LEAF);
        expect(ask("CertGetCertificateChain", 0, chained, 0, 0, rig.data(32), 0, 0, out)).toBe(1);
        const chain = rig.memory.pointer(out);
        release(chained);
        expect(ask("CertCloseStore", store, 2)).toEqual({ error: PENDING_CLOSE });
        expect(ask("CertCloseStore", store, 0)).toEqual({ error: 6 });
        expect(rig.memory.pointer(context + 4 * size)).toBe(store);
        release(context);
        rig.call("CertFreeCertificateChain", chain);
        expect(rig.blocks).toBe(free);
    });

    test("a store that is closed by force takes them along", () => {
        const store = openStore(), context = add(store, ROOT);
        expect(ask("CertGetCertificateChain", 0, context, 0, 0, rig.data(32), 0, 0, out)).toBe(1);
        const chain = rig.memory.pointer(out);
        // Now only the chain has it.
        release(context);
        expect(ask("CertCloseStore", store, 3)).toEqual({ error: PENDING_CLOSE });
        // This one can be where that of the chain was.
        const next = add(0, ROOT);
        rig.call("CertFreeCertificateChain", chain);
        expect(rig.pointer("CertDuplicateCertificateContext", next)).toBe(next);
        release(next);
        release(next);
        expect(rig.pointer("CertDuplicateCertificateContext", next)).toBe(0);
        expect(rig.blocks).toBe(free);
    });

    test("no file has a signature", () => {
        const fields = rig.data(Array(12).fill(0xff)), pointers = rig.data(Array(24).fill(0xff)), { memory } = rig;
        const query = (type: number) => ask("CryptQueryObject", type, text("C:\\game.exe", true), 0x400, 2, 0, fields, fields + 4, fields + 8, pointers, pointers + 8, pointers + 16);
        expect(query(3)).toEqual({ error: INVALID });
        expect(memory.u32(fields)).toBe(0xffffffff);
        expect(query(1)).toEqual({ error: NO_MATCH });
        expect([0, 4, 8].map(at => memory.u32(fields + at))).toEqual([0, 0, 0]);
        expect([0, 8, 16].map(at => memory.pointer(pointers + at))).toEqual([0, 0, 0]);
        expect(rig.call("CryptMsgClose", 0)).toBe(1);
    });

    if (abi === "i386") test("a savestate sees that something is open", () => {
        const seen = () => {
            const kinds: unknown[] = [];
            SystemResourceProvider.getInstance().captureState(object => kinds.push((object as { kind?: string }).kind));
            return kinds.filter(kind => kind === "certificates").length;
        };
        const before = seen(), store = openStore(), context = add(store, ROOT);
        rig.call("CertCloseStore", store, 0);
        expect(seen()).toBe(before + 1);
        release(context);
        expect(seen()).toBe(before);
    });
});

/** As much of the database of the browser as the keys need. `kept` has what is in it. */
function database(kept: Map<string, CryptoKey>, refuses = false) {
    const soon = (run: () => void) => { queueMicrotask(run); };
    const transaction = (_store: string, mode: string) => {
        const current: Record<string, any> = {};
        current.objectStore = () => ({
            get(id: string) {
                const request: Record<string, any> = {};
                soon(() => {
                    request.result = kept.get(id);
                    request.onsuccess();
                    soon(() => current.oncomplete());
                });
                return request;
            },
            add(key: CryptoKey, id: string) {
                expect([mode, kept.has(id)]).toEqual(["readwrite", false]);
                kept.set(id, key);
            },
        });
        return current;
    };
    return {
        open() {
            const request: Record<string, any> = { error: new Error("refused") };
            soon(() => {
                if (refuses) return request.onerror();
                request.result = { createObjectStore() {}, transaction, close() {} };
                request.onupgradeneeded();
                request.onsuccess();
            });
            return request;
        },
    };
}

describe.each(guestRigs())("protected data, %s", (abi, create) => {
    const system = System.getInstance() as any, { indexedDB } = globalThis, { registry } = system;
    let keys: Map<string, CryptoKey>, rig: GuestRig, size: number, output: number, nameOut: number;
    const play = (gameId: string, refuses = false) => {
        Object.assign(globalThis, { indexedDB: database(keys, refuses) });
        system.registry = { serialize: () => ({ gameId }) };
    };
    beforeEach(() => {
        keys = new Map();
        play("app:first");
        rig = create();
        size = rig.memory.pointerSize;
        output = rig.data(2 * size);
        nameOut = rig.data(size);
    });
    afterEach(() => {
        Object.assign(globalThis, { indexedDB });
        system.registry = registry;
    });

    const blob = (content: Uint8Array) => {
        const at = rig.data(2 * size);
        rig.memory.setU32(at, content.length);
        rig.memory.setPointer(at + size, rig.data(content.length ? content : 1));
        return at;
    };
    const result = () => Buffer.from(rig.memory.bytes(rig.memory.pointer(output + size), rig.memory.u32(output)));
    const untouched = () => { for (const at of [output, output + size, nameOut]) rig.memory.setPointer(at, 7); };
    const outputs = () => [rig.memory.u32(output), rig.memory.pointer(output + size), rig.memory.pointer(nameOut)];
    const secret = Buffer.from("local account"), entropy = Buffer.from("more"), description = "Данные";
    const protect = async (content: Uint8Array = secret, name = rig.data(Buffer.from(description + "\0", "utf16le"))) => {
        expect(await rig.finish("CryptProtectData", blob(content), name, blob(entropy), 0, 0, 1, output)).toMatchObject({ result: 1 });
        const sealed = result();
        expect(rig.call("LocalFree", rig.memory.pointer(output + size))).toBe(0);
        return sealed;
    };
    const unprotect = (sealed: Uint8Array, more: Uint8Array = entropy, name = nameOut) => rig.finish("CryptUnprotectData", blob(sealed), name, blob(more), 0, 0, 0, output);

    test("the data and its name come back in memory for LocalFree", async () => {
        const free = rig.blocks, sealed = await protect();
        expect(sealed.includes(secret)).toBe(false);
        expect([...keys.values()].map(key => key.extractable)).toEqual([false]);
        expect(await unprotect(sealed)).toMatchObject({ result: 1 });
        expect(result()).toEqual(secret);
        const name = rig.memory.pointer(nameOut);
        expect(Buffer.from(rig.memory.bytes(name, 14)).toString("utf16le")).toBe(description + "\0");
        for (const address of [name, rig.memory.pointer(output + size)]) expect(rig.call("LocalFree", address)).toBe(0);
        expect(rig.blocks).toBe(free);
    });

    test("data without content and without a name", async () => {
        const sealed = await protect(new Uint8Array(0), 0);
        expect(await unprotect(sealed)).toMatchObject({ result: 1 });
        expect(rig.memory.u32(output)).toBe(0);
        expect(rig.memory.pointer(output + size)).not.toBe(0);
        expect(rig.memory.u16(rig.memory.pointer(nameOut))).toBe(0);
        expect(await unprotect(sealed, entropy, 0)).toMatchObject({ result: 1 });
    });

    test("only the same game with the same entropy can open it", async () => {
        const sealed = await protect(), free = rig.blocks, damaged = Buffer.from(sealed);
        damaged[damaged.length - 1]! ^= 1;
        for (const [data, more] of [[sealed, Buffer.from("other")], [damaged, entropy]] as const) {
            untouched();
            expect(await unprotect(data, more)).toEqual({ result: 0, error: 13 });
            expect(outputs()).toEqual([0, 0, 0]);
        }
        play("app:second");
        expect(await unprotect(sealed)).toEqual({ result: 0, error: 0x8009000b });
        await protect();
        expect([...keys.keys()]).toEqual(["app:first", "app:second"]);
        expect(await unprotect(sealed)).toEqual({ result: 0, error: 13 });
        expect(rig.blocks).toBe(free);
    });

    test("what cannot be right is refused at once", async () => {
        const data = blob(secret), nowhere = rig.data(2 * size), asks = rig.data([4 * size, 0, 0, 0, 1, 0, 0, 0, ...Array(16).fill(0)]);
        const refused = async (error: number, name: string, ...args: number[]) => {
            untouched();
            expect(await rig.finish(name, ...args)).toEqual({ result: 0, error });
            expect(outputs()).toEqual([7, 7, 7]);
        };
        await refused(87, "CryptProtectData", 0, 0, 0, 0, 0, 0, output);
        await refused(87, "CryptProtectData", nowhere, 0, 0, 0, 0, 0, output);
        await refused(87, "CryptProtectData", data, 0, 0, 0, 0, 0, 0);
        await refused(87, "CryptProtectData", data, 0, 0, 0, 0, 0x20000000, output);
        await refused(50, "CryptProtectData", data, 0, 0, 0, asks, 0, output);
        await refused(87, "CryptUnprotectData", blob(Buffer.alloc(64, 1)), nameOut, 0, 0, 0, 0, output);
        await refused(87, "CryptUnprotectData", blob(new Uint8Array(0)), nameOut, 0, 0, 0, 0, output);
    });

    if (abi === "i386") test("the next program gets nothing of a call of the last one", async () => {
        const free = rig.blocks, call = rig.finish("CryptProtectData", blob(secret), 0, 0, 0, 0, 0, output);
        ++system.process.resetGeneration;
        expect(await call).toMatchObject({ result: 0 });
        expect([rig.memory.pointer(output + size), rig.blocks]).toEqual([0, free]);
    });

    test("nothing is left when the result has no place any more", async () => {
        const sealed = await protect(), free = rig.blocks;
        // Both places are asked for before the thread sleeps, and are gone afterwards.
        let asked = 0;
        const writable = spyOn(rig.memory, "writable").mockImplementation(() => ++asked <= 2);
        try {
            expect(await unprotect(sealed)).toEqual({ result: 0, error: 998 });
            expect(asked).toBe(3);
        } finally {
            writable.mockRestore();
        }
        expect([...outputs(), rig.blocks]).toEqual([0, 0, 0, free]);
    });

    test("without a place for the keys nothing is protected", async () => {
        const free = rig.blocks;
        for (const [game, refuses] of [["app:first", true], ["", false]] as const) {
            play(game, refuses);
            untouched();
            expect(await rig.finish("CryptProtectData", blob(secret), 0, 0, 0, 0, 0, output)).toEqual({ result: 0, error: 50 });
            expect(outputs()).toEqual([0, 0, 7]);
        }
        expect(rig.blocks).toBe(free);
    });
});
