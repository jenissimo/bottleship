/**
 * The C++ classes that the C runtime exports: the exceptions of the language itself and
 * type_info. msvcrt.dll has the exceptions in the global namespace, msvcr80.dll to msvcr120.dll
 * in `std`; one module answers for all of them, so it has both.
 *
 * The rows are those of msvcp140-exports, with `<self>` for the class inside its own signature.
 */
import { rows, type Msvcp140Export } from "./msvcp140-exports";

/** The classes and their bases. */
export const CRT_EXCEPTIONS = {
    exception: null, bad_cast: "exception", bad_typeid: "exception", __non_rtti_object: "bad_typeid",
} as const;
export type CrtExceptionClass = keyof typeof CRT_EXCEPTIONS;

export const CRT_EXCEPTION_SCOPES = [
    { prefix: "", decoration: "@@", self: "0@" },
    { prefix: "std.", decoration: "@std@@", self: "01@" },
] as const;
export type CrtExceptionKind = `${typeof CRT_EXCEPTION_SCOPES[number]["prefix"]}${CrtExceptionClass}`;

const EVERY_EXCEPTION = `
    copy          ?0  QAE@ABV<self>@Z  4
    dtor          ?1  UAE@XZ  0
    assign        ?4  QAEAAV<self>ABV<self>@Z  4
    deleting      ?_G  UAEPAXI@Z  4
    deleting      ?_E  UAEPAXI@Z  4
`;
const MESSAGE = "ctorMessage  ?0  QAE@PBD@Z  4";
const CLOSURE = "closure  ?_F  QAEXXZ  0";
const EXCEPTION_TABLES: Record<CrtExceptionClass, string> = {
    exception: `
        ctor          ?0  QAE@XZ  0
        ctorText      ?0  QAE@ABQBD@Z  4
        ctorConstant  ?0  QAE@ABQBDH@Z  8
        what          what  UBEPBDXZ  0
    `,
    bad_cast: `
        ${MESSAGE}
        ${CLOSURE}
        ctorText      ?0  QAE@ABQBD@Z  4
        ctorText      ?0  AAE@PBQBD@Z  4
    `,
    bad_typeid: `
        ${MESSAGE}
        ${CLOSURE}
    `,
    __non_rtti_object: MESSAGE,
};

/** Equality and order are int in msvcrt.dll and bool later. The node is where VC8 and later keep the names. */
const TYPE_INFO = `
    dtor     ?1  UAE@XZ  0
    equal    ?8  QBEHABV0@@Z  4
    equal    ?8  QBE_NABV0@@Z  4
    unequal  ?9  QBEHABV0@@Z  4
    unequal  ?9  QBE_NABV0@@Z  4
    before   before  QBEHABV1@@Z  4
    before   before  QBE_NABV1@@Z  4
    name     name  QBEPBDXZ  0
    name     name  QBEPBDPAU__type_info_node@@@Z  4
    name     _name_internal_method  QBEPBDPAU__type_info_node@@@Z  4
    nameOf   _Name_base  CAPBDPBV1@PAU__type_info_node@@@Z  8
    nameOf   _Name_base_internal  CAPBDPBV1@PAU__type_info_node@@@Z  8
    rawName  raw_name  QBEPBDXZ  0
    dtor     _type_info_dtor_internal_method  QAEXXZ  0
    dtor     _Type_info_dtor  CAXPAV1@@Z  4
    dtor     _Type_info_dtor_internal  CAXPAV1@@Z  4
`;

export const CRT_EXCEPTION_EXPORTS: Msvcp140Export[] = CRT_EXCEPTION_SCOPES.flatMap(({ prefix, decoration, self }) =>
    (Object.keys(CRT_EXCEPTIONS) as CrtExceptionClass[]).flatMap(name =>
        rows(prefix + name, name + decoration, (EVERY_EXCEPTION + EXCEPTION_TABLES[name]).replaceAll("<self>", self))));

export const TYPE_INFO_EXPORTS: Msvcp140Export[] = rows("type_info", "type_info@@", TYPE_INFO);
