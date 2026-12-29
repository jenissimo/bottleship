/**
 * Certificate stores in memory, for both ABIs. What the calls return is that of Windows 11.
 * https://learn.microsoft.com/en-us/windows/win32/api/wincrypt/
 */
import { Sha1 } from "@bottleship/formats/unpack";
import { LogCategory, Logger } from "../../core/logger";
import { fileTimeNow } from "../../runtime/filesystem/file-time";
import { readText, type GuestMemory, type SharedExport, type SharedExports } from "../guest";
import { nameAsText, NAME_EXPORTS } from "./certificate-names";
import { X509_ASN_ENCODING } from "./certificates";
import {
    cryptCall, CRYPT_E_EXISTS, CRYPT_E_NO_MATCH, CRYPT_E_NOT_FOUND, CRYPT_E_PENDING_CLOSE, E_INVALIDARG, ERROR_CALL_NOT_IMPLEMENTED,
    ERROR_FILE_NOT_FOUND, readBlob, reject, STATUS_ACCESS_VIOLATION, type CryptGuest,
} from "./crypt-guest";
import { parseCertificate, partOf, sameBytes, type Certificate } from "./der";

const PROVIDER_MEMORY = 2, STORE_DELETE = 0x10, CLOSE_FORCE = 1, CLOSE_CHECK = 2;

const openStore = cryptCall("pupup:p", (guest, provider, _encoding, _key, flags) => {
    // A number, or the address of a name.
    const name = provider > 0xffff ? readText(guest.memory, provider, false) : provider === PROVIDER_MEMORY ? "Memory" : `#${provider}`;
    if (name?.toLowerCase() !== "memory") {
        Logger.warn(LogCategory.SYSTEM, `CertOpenStore: there are only stores in memory, and none of the provider ${name}`);
        reject(ERROR_FILE_NOT_FOUND);
    }
    if (flags & STORE_DELETE) reject(ERROR_CALL_NOT_IMPLEMENTED);
    return guest.certificates.open(guest);
});

const closeStore = cryptCall("pu:u", (guest, store, flags) => {
    const { certificates } = guest;
    if (store && !certificates.close(guest, certificates.store(store), (flags & CLOSE_FORCE) !== 0) && flags & CLOSE_CHECK) reject(CRYPT_E_PENDING_CLOSE);
    return 1;
});

const sameName = (a: Certificate, ofA: "issuer" | "subject", b: Certificate, ofB: "issuer" | "subject"): boolean =>
    sameBytes(partOf(a, a[ofA].encoded), partOf(b, b[ofB].encoded));

const ADD_NEW = 1, ADD_USE_EXISTING = 2, ADD_ALWAYS = 4, ADD_NEWER = 6, ADD_NEWER_INHERIT_PROPERTIES = 7;

const addEncodedCertificate = cryptCall("pupuup:u", (guest, handle, encoding, data, size, disposition, out) => {
    const { memory, certificates } = guest;
    if (out) memory.setPointer(out, 0);
    const store = handle ? certificates.store(handle) : undefined;
    if (!(encoding & 0xffff)) reject(E_INVALIDARG);
    if (!(encoding & X509_ASN_ENCODING)) reject(ERROR_FILE_NOT_FOUND);
    if (size && !memory.readable(data, size)) reject(STATUS_ACCESS_VIOLATION);
    const certificate = parseCertificate(size ? memory.bytes(data, size) : new Uint8Array(0));
    if (disposition < ADD_NEW || disposition > ADD_NEWER_INHERIT_PROPERTIES) reject(E_INVALIDARG);
    const old = disposition === ADD_ALWAYS ? undefined : store?.contexts.find(({ certificate: other }) =>
        sameName(other, "issuer", certificate, "issuer") && sameBytes(partOf(other, other.serial), partOf(certificate, certificate.serial)));
    if (old && (disposition === ADD_NEW || (disposition >= ADD_NEWER && old.certificate.from >= certificate.from))) reject(CRYPT_E_EXISTS);
    if (!store && !out) return 1;
    const context = old && disposition === ADD_USE_EXISTING ? old : certificates.add(guest, store, certificate, old);
    if (out) {
        ++context.references;
        memory.setPointer(out, context.address);
    }
    return 1;
});

const freeContext: SharedExport<CryptGuest> = ["p:u", (guest, address) => {
    const context = guest.certificates.context(address);
    if (context) guest.certificates.release(guest, context);
    return 1;
}];

const duplicateContext: SharedExport<CryptGuest> = ["p:p", ({ certificates }, address) => {
    const context = certificates.context(address);
    if (!context) return 0;
    ++context.references;
    return address;
}];

type Match = (certificate: Certificate) => boolean;

/** The first one behind `previous` that matches. The program has given `previous` away. */
function next(guest: CryptGuest, handle: number, previous: number, matches: Match): number {
    const { certificates } = guest, { contexts } = certificates.store(handle), before = certificates.context(previous);
    const start = before ? contexts.indexOf(before) + 1 : 0;
    const found = previous && !start ? undefined : contexts.find(({ certificate }, i) => i >= start && matches(certificate));
    if (found) ++found.references;
    if (before) certificates.release(guest, before);
    return found?.address ?? reject(CRYPT_E_NOT_FOUND);
}

const enumerateCertificates = cryptCall("pp:p", (guest, store, previous) => next(guest, store, previous, () => true));

function sha1(bytes: Uint8Array): Uint8Array {
    const hash = new Sha1();
    hash.update(bytes);
    return hash.finalize();
}

/** The upper half of a CERT_FIND_ value. */
const COMPARE_ANY = 0, COMPARE_SHA1_HASH = 1, COMPARE_NAME = 2, COMPARE_NAME_STRING_A = 7, COMPARE_NAME_STRING_W = 8, COMPARE_SUBJECT_CERT = 11,
    COMPARE_ISSUER_OF = 12, COMPARE_EXISTING = 13;
/** The lower half when a name is that of the issuer. */
const INFO_ISSUER = 4;

function matcher({ memory, certificates }: CryptGuest, encoding: number, type: number, parameter: number): Match {
    const compare = type >>> 16, which = (type & 0xffff) === INFO_ISSUER ? "issuer" : "subject", encoded = (encoding & X509_ASN_ENCODING) !== 0;
    switch (compare) {
        case COMPARE_ANY: return () => true;
        case COMPARE_SHA1_HASH: {
            const hash = readBlob(memory, parameter);
            return ({ bytes }) => sameBytes(sha1(bytes), hash);
        }
        case COMPARE_NAME: {
            const name = readBlob(memory, parameter);
            return certificate => sameBytes(partOf(certificate, certificate[which].encoded), name);
        }
        case COMPARE_NAME_STRING_A: case COMPARE_NAME_STRING_W: {
            const text = parameter && readText(memory, parameter, compare === COMPARE_NAME_STRING_W)?.toLowerCase();
            return certificate => encoded && (!text || nameAsText(certificate[which]).toLowerCase().includes(text));
        }
        case COMPARE_SUBJECT_CERT: return encoded ? matchInfo(memory, parameter) : () => false;
        case COMPARE_ISSUER_OF: case COMPARE_EXISTING: {
            const other = certificates.context(parameter)?.certificate;
            if (!other) return () => false;
            return compare === COMPARE_EXISTING ? ({ bytes }) => sameBytes(bytes, other.bytes) : certificate => sameName(certificate, "subject", other, "issuer");
        }
        default:
            Logger.warn(LogCategory.SYSTEM, `CertFindCertificateInStore: nothing is found by 0x${type.toString(16)}`);
            return () => false;
    }
}

/** The certificate that a CERT_INFO names by its issuer and its serial number. */
function matchInfo(memory: GuestMemory, info: number): Match {
    const { pointerSize } = memory, serial = readBlob(memory, info + pointerSize).reverse(), issuer = readBlob(memory, info + 6 * pointerSize);
    return certificate => sameBytes(certificate.bytes.subarray(certificate.serial.body, certificate.serial.end), serial)
        && sameBytes(partOf(certificate, certificate.issuer.encoded), issuer);
}

const findCertificate = cryptCall("puuupp:p", (guest, store, encoding, _flags, type, parameter, previous) =>
    next(guest, store, previous, matcher(guest, encoding, type, parameter)));

const getChain = cryptCall("pppppupp:u", (guest, _engine, end, time, _store, parameters, flags, reserved, out) => {
    const { memory, certificates } = guest;
    memory.setPointer(out, 0);
    if (!parameters || reserved) reject(E_INVALIDARG);
    const context = certificates.context(end) ?? reject(E_INVALIDARG);
    const instant = time ? BigInt(memory.u32(time + 4)) << 32n | BigInt(memory.u32(time)) : fileTimeNow();
    memory.setPointer(out, certificates.addChain(guest, context, instant, flags));
    return 1;
});

const freeChain: SharedExport<CryptGuest> = ["p:v", (guest, chain) => {
    guest.certificates.freeChain(guest, chain);
    return 0;
}];

const OBJECT_FILE = 1, OBJECT_BLOB = 2;

/** Whatever it is given looks like a file without a signature. */
const queryObject = cryptCall("upuuupppppp:u", ({ memory }, object, _what, _content, _format, _flags, encoding, content, format, store, message, context) => {
    if (object !== OBJECT_FILE && object !== OBJECT_BLOB) reject(E_INVALIDARG);
    for (const number of [encoding, content, format]) if (number) memory.setU32(number, 0);
    for (const pointer of [store, message, context]) if (pointer) memory.setPointer(pointer, 0);
    return reject(CRYPT_E_NO_MATCH);
});

export const CERTIFICATE_EXPORTS: SharedExports<CryptGuest> = {
    CertOpenStore: openStore, CertCloseStore: closeStore, CertAddEncodedCertificateToStore: addEncodedCertificate,
    CertFreeCertificateContext: freeContext, CertDuplicateCertificateContext: duplicateContext,
    CertEnumCertificatesInStore: enumerateCertificates, CertFindCertificateInStore: findCertificate,
    CertGetCertificateChain: getChain, CertFreeCertificateChain: freeChain, CryptQueryObject: queryObject, ...NAME_EXPORTS,
    // Only CryptQueryObject could give a program a message.
    CryptMsgGetParam: cryptCall("puupp:u", () => reject(E_INVALIDARG)), CryptMsgClose: ["p:u", () => 1],
};
