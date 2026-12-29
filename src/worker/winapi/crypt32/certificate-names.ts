/** Names in certificates as text. */
import { ansiAndWide, encodeText, readText, writeText, type GuestMemory } from "../guest";
import type { CryptGuest } from "./crypt-guest";
import { alternativeName, type Certificate, type Name } from "./der";

const COMMON_NAME = "2.5.4.3", ORGANIZATION = "2.5.4.10", ORGANIZATIONAL_UNIT = "2.5.4.11", EMAIL_ADDRESS = "1.2.840.113549.1.9.1";
const KEYS: Readonly<Record<string, string>> = {
    [COMMON_NAME]: "CN", [ORGANIZATION]: "O", [ORGANIZATIONAL_UNIT]: "OU", [EMAIL_ADDRESS]: "E", "2.5.4.4": "SN", "2.5.4.5": "SERIALNUMBER", "2.5.4.6": "C",
    "2.5.4.7": "L", "2.5.4.8": "S", "2.5.4.9": "STREET", "2.5.4.12": "T", "2.5.4.13": "Description", "2.5.4.17": "PostalCode", "2.5.4.18": "POBox",
    "2.5.4.20": "Phone", "2.5.4.24": "X21Address", "2.5.4.42": "G", "2.5.4.43": "I", "2.5.4.46": "dnQualifier", "0.9.2342.19200300.100.1.25": "DC",
};
const SIMPLE_STRING = 1, OID_STRING = 2, X500_STRING = 3;
const SEMICOLON = 0x40000000, NO_PLUS = 0x20000000, NO_QUOTING = 0x10000000, NEW_LINE = 0x8000000, REVERSE = 0x2000000;

/** As CertNameToStr writes it. */
export function nameAsText({ parts }: Name, format = SIMPLE_STRING): string {
    const kind = format & 0xff, texts = parts.map(attributes => attributes.map(({ oid, text }) => {
        const key = kind === OID_STRING ? oid + "=" : kind === X500_STRING ? `${KEYS[oid] ?? "OID." + oid}=` : "";
        return key + (!(format & NO_QUOTING) && /^\s|\s$|[,+="\n<>#;]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text);
    }).join(format & NO_PLUS ? " " : " + "));
    return (format & REVERSE ? texts.reverse() : texts).join(format & SEMICOLON ? "; " : format & NEW_LINE ? "\r\n" : ", ");
}

/** The first attribute with one of these numbers, or the first of all. Windows starts with the last part of a name, which says most. */
function attributeOf({ parts }: Name, ...oids: string[]): string | undefined {
    const attributes = [...parts].reverse().flat();
    for (const oid of oids) {
        const found = attributes.find(attribute => attribute.oid === oid);
        if (found) return found.text;
    }
    return oids.length ? undefined : attributes[0]?.text;
}

const EMAIL = 1, RDN = 2, ATTRIBUTE = 3, SIMPLE_DISPLAY = 4, FRIENDLY_DISPLAY = 5, DNS = 6, URL = 7;
const RFC822_NAME = 0x81, DNS_NAME = 0x82, URI = 0x86;

function askedName(memory: GuestMemory, certificate: Certificate, type: number, ofIssuer: boolean, parameter: number): string {
    const name = ofIssuer ? certificate.issuer : certificate.subject, alternative = (tag: number) => ofIssuer ? undefined : alternativeName(certificate, tag);
    switch (type) {
        case EMAIL: return alternative(RFC822_NAME) ?? attributeOf(name, EMAIL_ADDRESS) ?? "";
        case RDN: return nameAsText(name, parameter ? memory.u32(parameter) : SIMPLE_STRING);
        case ATTRIBUTE: return (parameter ? attributeOf(name, readText(memory, parameter, false) ?? "") : attributeOf(name)) ?? "";
        case SIMPLE_DISPLAY: case FRIENDLY_DISPLAY:
            return attributeOf(name, COMMON_NAME, ORGANIZATIONAL_UNIT, ORGANIZATION, EMAIL_ADDRESS) ?? attributeOf(name) ?? alternative(RFC822_NAME) ?? "";
        case DNS: return alternative(DNS_NAME) ?? attributeOf(name, COMMON_NAME) ?? "";
        case URL: return alternative(URI) ?? "";
        default: return "";
    }
}

const NAME_OF_ISSUER = 1;

/** Without the name the program gets an empty one. */
export const NAME_EXPORTS = ansiAndWide<CryptGuest>("CertGetNameString", "puuppu:u", wide => ({ memory, certificates }, context, type, flags, parameter, buffer, room) => {
    const certificate = certificates.context(context)?.certificate;
    const name = certificate ? askedName(memory, certificate, type, (flags & NAME_OF_ISSUER) !== 0, parameter) : "";
    const needed = wide ? name.length + 1 : encodeText(name, false).length;
    if (!buffer || !room) return needed;
    // Only UTF-16 is cut where the buffer ends.
    return writeText(memory, buffer, room, wide || needed <= room ? name : "", wide) + 1;
});
