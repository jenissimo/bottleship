/** X.509 certificates in DER, as far as crypt32 takes them apart. https://www.rfc-editor.org/rfc/rfc5280 */
import { CRYPT_E_ASN1_BADTAG, CRYPT_E_ASN1_CORRUPT, CRYPT_E_ASN1_EOD, CRYPT_E_BAD_ENCODE, reject } from "./crypt-guest";

const BOOLEAN = 1, INTEGER = 2, BIT_STRING = 3, OCTET_STRING = 4, NULL = 5, OID = 6, UTF8 = 12, UTC_TIME = 23, GENERALIZED_TIME = 24,
    UNIVERSAL_STRING = 28, BMP_STRING = 30, SEQUENCE = 0x30, SET = 0x31;
const SUBJECT_ALTERNATIVE_NAME = "2.5.29.17";

/** An element: where it starts, and where its content does and ends. */
export interface DerValue { readonly tag: number; readonly start: number; readonly body: number; readonly end: number }

/** Lengths have to be definite, as short as they can be, and inside of what contains the element. */
class Reader {
    private cursor: number;
    private readonly limit: number;

    constructor(readonly bytes: Uint8Array, private readonly container?: DerValue) {
        this.cursor = container?.body ?? 0;
        this.limit = container?.end ?? bytes.length;
    }

    /** The tag of the next element, -1 at the end. */
    get tag(): number { return this.cursor < this.limit ? this.bytes[this.cursor]! : -1; }

    finish(): void { if (this.cursor !== this.limit) reject(CRYPT_E_ASN1_BADTAG); }

    take(expected?: number): DerValue {
        // Only the end of all data is told apart from an element that does not fit into another one.
        const missing = this.container ? CRYPT_E_ASN1_BADTAG : CRYPT_E_ASN1_EOD, start = this.cursor;
        if (start + 2 > this.limit) reject(missing);
        const tag = this.bytes[this.cursor++]!;
        if (!tag || (tag & 31) === 31 || (expected !== undefined && tag !== expected)) reject(CRYPT_E_ASN1_BADTAG);
        let length = this.bytes[this.cursor++]!;
        if (length >= 128) {
            const width = length - 128;
            if (!width || width > 4) reject(CRYPT_E_ASN1_BADTAG);
            if (this.cursor + width > this.limit) reject(missing);
            if (!this.bytes[this.cursor]) reject(CRYPT_E_ASN1_CORRUPT);
            length = 0;
            for (let i = 0; i < width; ++i) length = length * 256 + this.bytes[this.cursor++]!;
            if (length < 128) reject(CRYPT_E_ASN1_CORRUPT);
        }
        const body = this.cursor;
        this.cursor += length;
        if (this.cursor > this.limit) reject(missing);
        return { tag, start, body, end: this.cursor };
    }

    sequence(tag = SEQUENCE): Reader { return new Reader(this.bytes, this.take(tag)); }

    integer(): DerValue {
        const value = this.take(INTEGER), { body, end } = value, { bytes } = this;
        if (body === end || bytes[body]! & 128 || (end > body + 1 && !bytes[body] && bytes[body + 1]! < 128)) reject(CRYPT_E_ASN1_CORRUPT);
        return value;
    }

    oid(): string {
        const { body, end } = this.take(OID), parts: number[] = [];
        let part = 0;
        for (let i = body; i < end; ++i) {
            const byte = this.bytes[i]!;
            if (!part && byte === 128) reject(CRYPT_E_ASN1_CORRUPT);
            part = part * 128 + (byte & 127);
            if (!Number.isSafeInteger(part)) reject(CRYPT_E_ASN1_CORRUPT);
            if (byte >= 128) continue;
            if (parts.length) parts.push(part);
            else {
                const first = Math.min(2, Math.floor(part / 40));
                parts.push(first, part - first * 40);
            }
            part = 0;
        }
        if (!parts.length || part) reject(CRYPT_E_ASN1_CORRUPT);
        return parts.join(".");
    }

    algorithm(): Algorithm {
        const sequence = this.sequence(), oid = sequence.oid(), parameters = sequence.tag === -1 ? undefined : sequence.take();
        if (parameters?.tag === NULL && parameters.body !== parameters.end) reject(CRYPT_E_ASN1_CORRUPT);
        sequence.finish();
        return { oid, parameters };
    }

    bits(tag = BIT_STRING): DerValue {
        const value = this.take(tag), unused = this.bytes[value.body]!;
        if (value.body + 1 >= value.end || unused > 7 || (this.bytes[value.end - 1]! & ((1 << unused) - 1))) reject(CRYPT_E_ASN1_CORRUPT);
        return value;
    }

    name(): Name {
        const encoded = this.take(SEQUENCE), relative = new Reader(this.bytes, encoded), parts: Attribute[][] = [];
        while (relative.tag !== -1) {
            const set = relative.sequence(SET), attributes: Attribute[] = [];
            if (set.tag === -1) reject(CRYPT_E_ASN1_CORRUPT);
            while (set.tag !== -1) {
                const attribute = set.sequence();
                attributes.push({ oid: attribute.oid(), text: textOf(this.bytes, attribute.take()) });
                attribute.finish();
            }
            parts.push(attributes);
        }
        return { encoded, parts };
    }

    /** As a FILETIME. */
    time(): bigint {
        const { tag, body, end } = this.take();
        if (tag !== UTC_TIME && tag !== GENERALIZED_TIME) reject(CRYPT_E_ASN1_BADTAG);
        const digits = String.fromCharCode(...this.bytes.subarray(body, end));
        if (!(tag === UTC_TIME ? /^\d{12}Z$/ : /^\d{14}Z$/).test(digits)) reject(CRYPT_E_BAD_ENCODE);
        let year = Number(digits.slice(0, -11));
        if (tag === UTC_TIME) year += year < 50 ? 2000 : 1900;
        const [month, day, hour, minute, second] = digits.slice(-11, -1).match(/../g)!.map(Number) as [number, number, number, number, number];
        const time = Date.UTC(year, month - 1, day, hour, minute, second);
        if (year < 1601 || month < 1 || month > 12 || day < 1 || new Date(time).getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) reject(CRYPT_E_BAD_ENCODE);
        return BigInt(time + 11_644_473_600_000) * 10_000n;
    }
}

/** The text of an attribute, whose tag is the encoding. */
function textOf(bytes: Uint8Array, { tag, body, end }: DerValue): string {
    const content = bytes.subarray(body, end);
    if (tag === UTF8) return new TextDecoder().decode(content);
    if (tag === BMP_STRING) return new TextDecoder("utf-16be").decode(content);
    if (tag !== UNIVERSAL_STRING) return Array.from(content, byte => String.fromCharCode(byte)).join("");
    let text = "";
    for (let i = 0; i + 4 <= content.length; i += 4) {
        const point = content[i]! * 0x1000000 + (content[i + 1]! << 16 | content[i + 2]! << 8 | content[i + 3]!);
        text += point <= 0x10ffff ? String.fromCodePoint(point) : "\ufffd";
    }
    return text;
}

export interface Algorithm { readonly oid: string; readonly parameters?: DerValue }
export interface Attribute { readonly oid: string; readonly text: string }
/** Its parts have one attribute each as a rule. */
export interface Name { readonly encoded: DerValue; readonly parts: readonly (readonly Attribute[])[] }
interface Extension { readonly oid: string; readonly critical: boolean; readonly value: DerValue }

export interface Certificate {
    readonly bytes: Uint8Array;
    readonly version: number;
    readonly serial: DerValue;
    readonly signature: Algorithm;
    readonly issuer: Name;
    readonly from: bigint;
    readonly until: bigint;
    readonly subject: Name;
    readonly algorithm: Algorithm;
    readonly key: DerValue;
    readonly issuerId?: DerValue;
    readonly subjectId?: DerValue;
    readonly extensions: readonly Extension[];
}

/** What follows the certificate in `data` does not belong to it. */
export function parseCertificate(data: Uint8Array): Certificate {
    const whole = new Reader(data).take(SEQUENCE), bytes = data.slice(0, whole.end), certificate = new Reader(bytes, whole), signed = certificate.sequence();
    let version = 0;
    if (signed.tag === 0xa0) {
        const field = signed.sequence(0xa0), value = field.integer();
        version = bytes[value.body]!;
        if (value.end !== value.body + 1) reject(CRYPT_E_ASN1_CORRUPT);
        field.finish();
    }
    const serial = signed.integer(), signature = signed.algorithm(), issuer = signed.name();
    const validity = signed.sequence(), from = validity.time(), until = validity.time();
    validity.finish();
    const subject = signed.name(), publicKey = signed.sequence(), algorithm = publicKey.algorithm(), key = publicKey.bits();
    publicKey.finish();
    const issuerId = version && signed.tag === 0x81 ? signed.bits(0x81) : undefined;
    const subjectId = version && signed.tag === 0x82 ? signed.bits(0x82) : undefined;
    const extensions = version >= 2 && signed.tag === 0xa3 ? readExtensions(signed.sequence(0xa3)) : [];
    signed.finish();
    if (certificate.algorithm().oid !== signature.oid) reject(CRYPT_E_ASN1_CORRUPT);
    certificate.bits();
    certificate.finish();
    return { bytes, version, serial, signature, issuer, from, until, subject, algorithm, key, issuerId, subjectId, extensions };
}

function readExtensions(wrapper: Reader): Extension[] {
    const list = wrapper.sequence(), extensions: Extension[] = [], { bytes } = wrapper;
    wrapper.finish();
    while (list.tag !== -1) {
        const extension = list.sequence(), oid = extension.oid(), critical = extension.tag === BOOLEAN;
        if (extensions.some(other => other.oid === oid)) reject(CRYPT_E_ASN1_CORRUPT);
        if (critical) {
            const { body, end } = extension.take(BOOLEAN);
            if (end !== body + 1 || bytes[body] !== 255) reject(CRYPT_E_ASN1_CORRUPT);
        }
        extensions.push({ oid, critical, value: extension.take(OCTET_STRING) });
        extension.finish();
    }
    if (!extensions.length) reject(CRYPT_E_ASN1_CORRUPT);
    return extensions;
}

export const partOf = ({ bytes }: Certificate, { start, end }: DerValue): Uint8Array => bytes.subarray(start, end);

export const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i]);

export const isSelfIssued = (certificate: Certificate): boolean =>
    sameBytes(partOf(certificate, certificate.issuer.encoded), partOf(certificate, certificate.subject.encoded));

/** The first of the other names of the subject that has this tag: 0x81 an e-mail address, 0x82 a host and 0x86 a URL. */
export function alternativeName({ bytes, extensions }: Certificate, tag: number): string | undefined {
    const extension = extensions.find(({ oid }) => oid === SUBJECT_ALTERNATIVE_NAME);
    if (!extension) return undefined;
    const names = new Reader(bytes, extension.value).sequence();
    while (names.tag !== -1) {
        const name = names.take();
        if (name.tag === tag) return textOf(bytes, name);
    }
    return undefined;
}
