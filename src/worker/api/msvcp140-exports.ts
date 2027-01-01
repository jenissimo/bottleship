/**
 * The exports of MSVCP140.dll that the module implements: decorated names and the argument
 * bytes a member function pops.
 *
 * One row is `key  name  signature  bytes`. The module's handlers are found by `key`; the
 * decorated name is `?name@` + the class of the table + `signature`. In a table of a
 * character template `%` stands for the character type and `&` for its int_type, so one row
 * describes the narrow and the wide export. Cdecl functions pop nothing; their rows carry
 * the size of their arguments, which the handler reads.
 */

export interface Msvcp140Export {
    name: string;
    /** `<kind>.<key>`: the handler of the module that serves this export. */
    handler: string;
    /** Argument bytes on the stack. */
    bytes: number;
    cdecl: boolean;
}

/** Decoration of a character type and of the int_type of its traits. */
export const NARROW = { char: "D", int: "H" } as const;
export const WIDE = { char: "_W", int: "G" } as const;
export type CharCode = typeof NARROW | typeof WIDE;

const traits = (c: string): string => `U?$char_traits@${c}@std@@`;
const template = (name: string) => (c: string): string => `?$${name}@${c}${traits(c)}@std@@`;

const TOKENS: Record<string, (c: string) => string> = {
    "<SB>": c => `V?$basic_streambuf@${c}${traits(c)}@`,
    "<OS>": c => `V?$basic_ostream@${c}${traits(c)}@`,
    "<IOS>": c => `V?$basic_ios@${c}${traits(c)}@`,
    "<II>": c => `V?$istreambuf_iterator@${c}${traits(c)}@`,
    "<OI>": c => `V?$ostreambuf_iterator@${c}${traits(c)}@`,
    "<POS>": () => "V?$fpos@U_Mbstatet@@@",
};

export function rows(kind: string, owner: string, table: string, code?: CharCode): Msvcp140Export[] {
    const out: Msvcp140Export[] = [];
    for (const line of table.split("\n")) {
        if (!line.trim()) continue;
        const [key, op, signature, bytes] = line.trim().split(/\s+/) as [string, string, string, string];
        let suffix = signature;
        if (code) {
            suffix = suffix.replace(/<[A-Z]+>|[%&]/g, token =>
                token === "%" ? code.char : token === "&" ? code.int : TOKENS[token]!(code.char));
        }
        out.push({
            name: `?${op}${op.startsWith("?") ? "" : "@"}${owner}${suffix}`,
            handler: `${kind}.${key}`,
            bytes: Number(bytes),
            // S, C and K are static members, Y is a free function.
            cdecl: /^(?:[SCK]A|YA)/.test(suffix),
        });
    }
    return out;
}

const IOS_BASE = `
    ctor                ?0  IAE@XZ  0
    dtor                ?1  UAE@XZ  0
    fails               ?7  QBE_NXZ  0
    works               ?B  QBE_NXZ  0
    addStandard         _Addstd  SAXPAV12@@Z  4
    callEvents          _Callfns  AAEXW4event@12@@Z  4
    findSlot            _Findarr  AAEAAU_Iosarray@12@H@Z  4
    init                _Init  IAEXXZ  0
    baseDtor            _Ios_base_dtor  CAXPAV12@@Z  4
    tidy                _Tidy  AAEXXZ  0
    bad                 bad  QBE_NXZ  0
    clear               clear  QAEXH@Z  4
    clearRaise          clear  QAEXH_N@Z  8
    clear               clear  QAEXI@Z  4
    copyfmt             copyfmt  QAEAAV12@ABV12@@Z  4
    eof                 eof  QBE_NXZ  0
    setExceptions       exceptions  QAEXH@Z  4
    setExceptions       exceptions  QAEXI@Z  4
    exceptions          exceptions  QBEHXZ  0
    fail                fail  QBE_NXZ  0
    setFlags            flags  QAEHH@Z  4
    flags               flags  QBEHXZ  0
    getloc              getloc  QBE?AVlocale@2@XZ  4
    good                good  QBE_NXZ  0
    imbue               imbue  QAE?AVlocale@2@ABV32@@Z  8
    iword               iword  QAEAAJH@Z  4
    setPrecision        precision  QAE_J_J@Z  8
    precision           precision  QBE_JXZ  0
    pword               pword  QAEAAPAXH@Z  4
    rdstate             rdstate  QBEHXZ  0
    registerCallback    register_callback  QAEXP6AXW4event@12@AAV12@H@ZH@Z  8
    setf                setf  QAEHH@Z  4
    setfMask            setf  QAEHHH@Z  8
    setstate            setstate  QAEXH@Z  4
    setstateRaise       setstate  QAEXH_N@Z  8
    setstate            setstate  QAEXI@Z  4
    swap                swap  QAEXAAV12@@Z  4
    syncWithStdio       sync_with_stdio  SA_N_N@Z  4
    unsetf              unsetf  QAEXH@Z  4
    setWidth            width  QAE_J_J@Z  8
    width               width  QBE_JXZ  0
    xalloc              xalloc  SAHXZ  0
`;

const IOS_INIT = `
    ctor                ?0  QAE@XZ  0
    dtor                ?1  QAE@XZ  0
    assign              ?4  QAEAAV012@ABV012@@Z  4
    count               _Init_cnt_func  CAAAHXZ  0
    ctorOf              _Init_ctor  CAXPAV123@@Z  4
    dtorOf              _Init_dtor  CAXPAV123@@Z  4
`;

const IOS = `
    ctor                ?0  IAE@XZ  0
    ctorBuffer          ?0  QAE@PA<SB>1@@Z  4
    dtor                ?1  UAE@XZ  0
    clearRaise          clear  QAEXH_N@Z  8
    clear               clear  QAEXI@Z  4
    copyfmt             copyfmt  QAEAAV12@ABV12@@Z  4
    setFill             fill  QAE%%@Z  4
    fill                fill  QBE%XZ  0
    imbue               imbue  QAE?AVlocale@2@ABV32@@Z  8
    init                init  IAEXPA<SB>2@_N@Z  8
    move                move  QAEX$$QAV12@@Z  4
    move                move  QAEXAAV12@@Z  4
    narrow              narrow  QBED%D@Z  8
    setRdbuf            rdbuf  QAEPA<SB>2@PAV32@@Z  4
    rdbuf               rdbuf  QBEPA<SB>2@XZ  0
    storeRdbuf          set_rdbuf  QAEXPA<SB>2@@Z  4
    setstateRaise       setstate  QAEXH_N@Z  8
    setstate            setstate  QAEXI@Z  4
    swap                swap  QAEXAAV12@@Z  4
    setTie              tie  QAEPA<OS>2@PAV32@@Z  4
    tie                 tie  QBEPA<OS>2@XZ  0
    widen               widen  QBE%D@Z  4
`;

const STREAMBUF = `
    copyCtor            ?0  IAE@ABV01@@Z  4
    ctorUninitialized   ?0  IAE@W4_Uninitialized@1@@Z  4
    ctor                ?0  IAE@XZ  0
    dtor                ?1  UAE@XZ  0
    assign              ?4  IAEAAV01@ABV01@@Z  4
    _Gnavail            _Gnavail  IBE_JXZ  0
    _Gndec              _Gndec  IAEPA%XZ  0
    _Gninc              _Gninc  IAEPA%XZ  0
    _Gnpreinc           _Gnpreinc  IAEPA%XZ  0
    initPointers        _Init  IAEXPAPA%0PAH001@Z  24
    init                _Init  IAEXXZ  0
    _Lock               _Lock  UAEXXZ  0
    _Pnavail            _Pnavail  IBE_JXZ  0
    _Pninc              _Pninc  IAEPA%XZ  0
    _Unlock             _Unlock  UAEXXZ  0
    eback               eback  IBEPA%XZ  0
    egptr               egptr  IBEPA%XZ  0
    epptr               epptr  IBEPA%XZ  0
    gbump               gbump  IAEXH@Z  4
    getloc              getloc  QBE?AVlocale@2@XZ  4
    gptr                gptr  IBEPA%XZ  0
    imbue               imbue  MAEXABVlocale@2@@Z  4
    in_avail            in_avail  QAE_JXZ  0
    overflow            overflow  MAE&&@Z  4
    pbackfail           pbackfail  MAE&&@Z  4
    pbase               pbase  IBEPA%XZ  0
    pbump               pbump  IAEXH@Z  4
    pptr                pptr  IBEPA%XZ  0
    pubimbue            pubimbue  QAE?AVlocale@2@ABV32@@Z  8
    pubseekoff          pubseekoff  QAE?A<POS>2@_JHH@Z  20
    pubseekoff          pubseekoff  QAE?A<POS>2@_JII@Z  20
    pubseekpos          pubseekpos  QAE?A<POS>2@V32@H@Z  32
    pubseekpos          pubseekpos  QAE?A<POS>2@V32@I@Z  32
    pubsetbuf           pubsetbuf  QAEPAV12@PA%_J@Z  12
    pubsync             pubsync  QAEHXZ  0
    sbumpc              sbumpc  QAE&XZ  0
    seekoff             seekoff  MAE?A<POS>2@_JHH@Z  20
    seekpos             seekpos  MAE?A<POS>2@V32@H@Z  32
    setbuf              setbuf  MAEPAV12@PA%_J@Z  12
    setg                setg  IAEXPA%00@Z  12
    setpThree           setp  IAEXPA%00@Z  12
    setp                setp  IAEXPA%0@Z  8
    sgetc               sgetc  QAE&XZ  0
    sgetn               sgetn  QAE_JPA%_J@Z  12
    showmanyc           showmanyc  MAE_JXZ  0
    snextc              snextc  QAE&XZ  0
    sputbackc           sputbackc  QAE&%@Z  4
    sputc               sputc  QAE&%@Z  4
    sputn               sputn  QAE_JPB%_J@Z  12
    stossc              stossc  QAEXXZ  0
    sungetc             sungetc  QAE&XZ  0
    swap                swap  IAEXAAV12@@Z  4
    sync                sync  MAEHXZ  0
    uflow               uflow  MAE&XZ  0
    underflow           underflow  MAE&XZ  0
    xsgetn              xsgetn  MAE_JPA%_J@Z  12
    xsputn              xsputn  MAE_JPB%_J@Z  12
`;

const OSTREAM = `
    moveCtor            ?0  IAE@$$QAV01@@Z  8
    ctorBuffer          ?0  QAE@PA<SB>1@_N@Z  12
    ctorUninitialized   ?0  QAE@W4_Uninitialized@1@_N@Z  12
    dtor                ?1  UAE@XZ  0
    moveAssign          ?4  IAEAAV01@$$QAV01@@Z  4
    putShort            ?6  QAEAAV01@F@Z  4
    putUnsignedShort    ?6  QAEAAV01@G@Z  4
    putLong             ?6  QAEAAV01@H@Z  4
    putUnsignedLong     ?6  QAEAAV01@I@Z  4
    putLong             ?6  QAEAAV01@J@Z  4
    putUnsignedLong     ?6  QAEAAV01@K@Z  4
    putFloat            ?6  QAEAAV01@M@Z  4
    putDouble           ?6  QAEAAV01@N@Z  8
    putLongDouble       ?6  QAEAAV01@O@Z  8
    manipulate          ?6  QAEAAV01@P6AAAV01@AAV01@@Z@Z  4
    manipulateIos       ?6  QAEAAV01@P6AAA<IOS>1@AAV21@@Z@Z  4
    manipulateIos       ?6  QAEAAV01@P6AAAVios_base@1@AAV21@@Z@Z  4
    putBuffer           ?6  QAEAAV01@PA<SB>1@@Z  4
    putPointer          ?6  QAEAAV01@PBX@Z  4
    putInt64            ?6  QAEAAV01@_J@Z  8
    putUnsigned64       ?6  QAEAAV01@_K@Z  8
    putBool             ?6  QAEAAV01@_N@Z  4
    vbaseDtor           ?_D  QAEXXZ  0
    _Osfx               _Osfx  QAEXXZ  0
    flush               flush  QAEAAV12@XZ  0
    opfx                opfx  QAE_NXZ  0
    osfx                osfx  QAEXXZ  0
    put                 put  QAEAAV12@%@Z  4
    seekpPosition       seekp  QAEAAV12@<POS>2@@Z  24
    seekp               seekp  QAEAAV12@_JH@Z  12
    swap                swap  IAEXAAV12@@Z  4
    tellp               tellp  QAE?A<POS>2@XZ  4
    write               write  QAEAAV12@PB%_J@Z  12
`;

const ISTREAM = `
    moveCtor            ?0  IAE@$$QAV01@@Z  8
    ctorBufferInit      ?0  QAE@PA<SB>1@_N1@Z  16
    ctorBuffer          ?0  QAE@PA<SB>1@_N@Z  12
    ctorUninitialized   ?0  QAE@W4_Uninitialized@1@@Z  8
    dtor                ?1  UAE@XZ  0
    moveAssign          ?4  IAEAAV01@$$QAV01@@Z  4
    getShort            ?5  QAEAAV01@AAF@Z  4
    getUnsignedShort    ?5  QAEAAV01@AAG@Z  4
    getInt              ?5  QAEAAV01@AAH@Z  4
    getUnsignedLong     ?5  QAEAAV01@AAI@Z  4
    getLong             ?5  QAEAAV01@AAJ@Z  4
    getUnsignedLong     ?5  QAEAAV01@AAK@Z  4
    getFloat            ?5  QAEAAV01@AAM@Z  4
    getDouble           ?5  QAEAAV01@AAN@Z  4
    getDouble           ?5  QAEAAV01@AAO@Z  4
    getPointer          ?5  QAEAAV01@AAPAX@Z  4
    getInt64            ?5  QAEAAV01@AA_J@Z  4
    getUnsigned64       ?5  QAEAAV01@AA_K@Z  4
    getBool             ?5  QAEAAV01@AA_N@Z  4
    manipulate          ?5  QAEAAV01@P6AAAV01@AAV01@@Z@Z  4
    manipulateIos       ?5  QAEAAV01@P6AAA<IOS>1@AAV21@@Z@Z  4
    manipulateIos       ?5  QAEAAV01@P6AAAVios_base@1@AAV21@@Z@Z  4
    getBuffer           ?5  QAEAAV01@PA<SB>1@@Z  4
    vbaseDtor           ?_D  QAEXXZ  0
    _Ipfx               _Ipfx  QAE_N_N@Z  4
    gcount              gcount  QBE_JXZ  0
    getCharacter        get  QAEAAV12@AA%@Z  4
    getInto             get  QAEAAV12@AA<SB>2@@Z  4
    getIntoDelimited    get  QAEAAV12@AA<SB>2@%@Z  8
    getText             get  QAEAAV12@PA%_J@Z  12
    getTextDelimited    get  QAEAAV12@PA%_J%@Z  16
    get                 get  QAE&XZ  0
    getline             getline  QAEAAV12@PA%_J@Z  12
    getlineDelimited    getline  QAEAAV12@PA%_J%@Z  16
    ignore              ignore  QAEAAV12@_J&@Z  12
    _Ipfx               ipfx  QAE_N_N@Z  4
    isfx                isfx  QAEXXZ  0
    peek                peek  QAE&XZ  0
    putback             putback  QAEAAV12@%@Z  4
    read                read  QAEAAV12@PA%_J@Z  12
    readsome            readsome  QAE_JPA%_J@Z  12
    seekgPosition       seekg  QAEAAV12@<POS>2@@Z  24
    seekg               seekg  QAEAAV12@_JH@Z  12
    swap                swap  IAEXAAV12@@Z  4
    sync                sync  QAEHXZ  0
    tellg               tellg  QAE?A<POS>2@XZ  4
    unget               unget  QAEAAV12@XZ  0
`;

const IOSTREAM = `
    moveCtor            ?0  IAE@$$QAV01@@Z  8
    ctorBuffer          ?0  QAE@PA<SB>1@@Z  8
    dtor                ?1  UAE@XZ  0
    moveAssign          ?4  IAEAAV01@$$QAV01@@Z  4
    vbaseDtor           ?_D  QAEXXZ  0
    swap                swap  IAEXAAV12@@Z  4
`;

const GET_SIGNATURE = "?A<II>2@V32@0AAVios_base@2@AAHAA";
const NUM_GET = `
    ctorInfo            ?0  QAE@ABV_Locinfo@1@I@Z  8
    ctor                ?0  QAE@I@Z  4
    dtor                ?1  MAE@XZ  0
    closure             ?_F  QAEXXZ  0
    _Getcat             _Getcat  SAIPAPBVfacet@locale@2@PBV42@@Z  8
    init                _Init  IAEXABV_Locinfo@2@@Z  4
${["do_get", "get"].map(op => [["UnsignedShort", "G"], ["UnsignedInt", "I"], ["Long", "J"], ["UnsignedLong", "K"], ["Float", "M"],
        ["Double", "N"], ["LongDouble", "O"], ["Pointer", "PAX"], ["Int64", "_J"], ["Unsigned64", "_K"], ["Bool", "_N"]]
    .map(([key, type]) => `${op}${key}  ${op}  ${op === "get" ? "Q" : "M"}BE${GET_SIGNATURE}${type}@Z  32`).join("\n")).join("\n")}
`;

const PUT_SIGNATURE = "?A<OI>2@V32@AAVios_base@2@%";
const NUM_PUT = `
    ctorInfo            ?0  QAE@ABV_Locinfo@1@I@Z  8
    ctor                ?0  QAE@I@Z  4
    dtor                ?1  MAE@XZ  0
    closure             ?_F  QAEXXZ  0
    _Getcat             _Getcat  SAIPAPBVfacet@locale@2@PBV42@@Z  8
    init                _Init  IAEXABV_Locinfo@2@@Z  4
${["do_put", "put"].map(op => [["Long", "J", 24], ["UnsignedLong", "K", 24], ["Double", "N", 28], ["LongDouble", "O", 28], ["Pointer", "PBX", 24],
        ["Int64", "_J", 28], ["Unsigned64", "_K", 28], ["Bool", "_N", 24]]
    .map(([key, type, bytes]) => `${op}${key}  ${op}  ${op === "put" ? "Q" : "M"}BE${PUT_SIGNATURE}${type}@Z  ${bytes}`).join("\n")).join("\n")}
`;

const CTYPE_NARROW = `
    ctorInfo            ?0  QAE@ABV_Locinfo@1@I@Z  8
    ctorTable           ?0  QAE@PBF_NI@Z  12
    dtor                ?1  MAE@XZ  0
    closure             ?_F  QAEXXZ  0
    _Getcat             _Getcat  SAIPAPBVfacet@locale@2@PBV42@@Z  8
    init                _Init  IAEXABV_Locinfo@2@@Z  4
    tidy                _Tidy  IAEXXZ  0
    classicTable        classic_table  SAPBFXZ  0
    do_narrow           do_narrow  MBEDDD@Z  8
    do_narrowText       do_narrow  MBEPBDPBD0DPAD@Z  16
    do_tolower          do_tolower  MBEDD@Z  4
    do_tolowerText      do_tolower  MBEPBDPADPBD@Z  8
    do_toupper          do_toupper  MBEDD@Z  4
    do_toupperText      do_toupper  MBEPBDPADPBD@Z  8
    do_widen            do_widen  MBEDD@Z  4
    do_widenText        do_widen  MBEPBDPBD0PAD@Z  12
    isText              is  QBEPBDPBD0PAF@Z  12
    is                  is  QBE_NFD@Z  8
    narrow              narrow  QBEDDD@Z  8
    narrowText          narrow  QBEPBDPBD0DPAD@Z  16
    scan_is             scan_is  QBEPBDFPBD0@Z  12
    scan_not            scan_not  QBEPBDFPBD0@Z  12
    table               table  QBEPBFXZ  0
    tolower             tolower  QBEDD@Z  4
    tolowerText         tolower  QBEPBDPADPBD@Z  8
    toupper             toupper  QBEDD@Z  4
    toupperText         toupper  QBEPBDPADPBD@Z  8
    widen               widen  QBEDD@Z  4
    widenText           widen  QBEPBDPBD0PAD@Z  12
`;

const CTYPE_WIDE = `
    ctorInfo            ?0  QAE@ABV_Locinfo@1@I@Z  8
    ctor                ?0  QAE@I@Z  4
    dtor                ?1  MAE@XZ  0
    closure             ?_F  QAEXXZ  0
    do_narrow           _Donarrow  IBED_WD@Z  8
    do_widen            _Dowiden  IBE_WD@Z  4
    _Getcat             _Getcat  SAIPAPBVfacet@locale@2@PBV42@@Z  8
    init                _Init  IAEXABV_Locinfo@2@@Z  4
    do_isText           do_is  MBEPB_WPB_W0PAF@Z  12
    do_is               do_is  MBE_NF_W@Z  8
    do_narrow           do_narrow  MBED_WD@Z  8
    do_narrowText       do_narrow  MBEPB_WPB_W0DPAD@Z  16
    do_scan_is          do_scan_is  MBEPB_WFPB_W0@Z  12
    do_scan_not         do_scan_not  MBEPB_WFPB_W0@Z  12
    do_tolowerText      do_tolower  MBEPB_WPA_WPB_W@Z  8
    do_tolower          do_tolower  MBE_W_W@Z  4
    do_toupperText      do_toupper  MBEPB_WPA_WPB_W@Z  8
    do_toupper          do_toupper  MBE_W_W@Z  4
    do_widenText        do_widen  MBEPBDPBD0PA_W@Z  12
    do_widen            do_widen  MBE_WD@Z  4
    isText              is  QBEPB_WPB_W0PAF@Z  12
    is                  is  QBE_NF_W@Z  8
    narrow              narrow  QBED_WD@Z  8
    narrowText          narrow  QBEPB_WPB_W0DPAD@Z  16
    scan_is             scan_is  QBEPB_WFPB_W0@Z  12
    scan_not            scan_not  QBEPB_WFPB_W0@Z  12
    tolowerText         tolower  QBEPB_WPA_WPB_W@Z  8
    tolower             tolower  QBE_W_W@Z  4
    toupperText         toupper  QBEPB_WPA_WPB_W@Z  8
    toupper             toupper  QBE_W_W@Z  4
    widenText           widen  QBEPBDPBD0PA_W@Z  12
    widen               widen  QBE_WD@Z  4
`;

const CTYPE_BASE = `
    ctor                ?0  QAE@I@Z  4
    dtor                ?1  UAE@XZ  0
    closure             ?_F  QAEXXZ  0
`;

const CODECVT_BASE = `
    ctor                ?0  QAE@I@Z  4
    dtor                ?1  UAE@XZ  0
    closure             ?_F  QAEXXZ  0
    always_noconv       always_noconv  QBE_NXZ  0
    do_always_noconv    do_always_noconv  MBE_NXZ  0
    do_encoding         do_encoding  MBEHXZ  0
    do_max_length       do_max_length  MBEHXZ  0
    encoding            encoding  QBEHXZ  0
    max_length          max_length  QBEHXZ  0
`;

const CODECVT = `
    ctorInfo            ?0  QAE@ABV_Locinfo@1@I@Z  8
    ctor                ?0  QAE@I@Z  4
    dtor                ?1  MAE@XZ  0
    closure             ?_F  QAEXXZ  0
    _Getcat             _Getcat  SAIPAPBVfacet@locale@2@PBV42@@Z  8
    init                _Init  IAEXABV_Locinfo@2@@Z  4
    do_always_noconv    do_always_noconv  MBE_NXZ  0
    do_length           do_length  MBEHAAU_Mbstatet@@PBD1I@Z  16
    do_unshift          do_unshift  MBEHAAU_Mbstatet@@PAD1AAPAD@Z  16
    length              length  QBEHAAU_Mbstatet@@PBD1I@Z  16
    unshift             unshift  QBEHAAU_Mbstatet@@PAD1AAPAD@Z  16
`;
const CODECVT_NARROW = `${CODECVT}
    do_in               do_in  MBEHAAU_Mbstatet@@PBD1AAPBDPAD3AAPAD@Z  28
    do_out              do_out  MBEHAAU_Mbstatet@@PBD1AAPBDPAD3AAPAD@Z  28
    in                  in  QBEHAAU_Mbstatet@@PBD1AAPBDPAD3AAPAD@Z  28
    out                 out  QBEHAAU_Mbstatet@@PBD1AAPBDPAD3AAPAD@Z  28
`;
const CODECVT_WIDE = `${CODECVT}
    do_encoding         do_encoding  MBEHXZ  0
    do_max_length       do_max_length  MBEHXZ  0
    do_in               do_in  MBEHAAU_Mbstatet@@PBD1AAPBDPA_W3AAPA_W@Z  28
    do_out              do_out  MBEHAAU_Mbstatet@@PB_W1AAPB_WPAD3AAPAD@Z  28
    in                  in  QBEHAAU_Mbstatet@@PBD1AAPBDPA_W3AAPA_W@Z  28
    out                 out  QBEHAAU_Mbstatet@@PB_W1AAPB_WPAD3AAPAD@Z  28
`;

const FACET = `
    ctor                ?0  IAE@I@Z  4
    dtor                ?1  MAE@XZ  0
    closure             ?_F  QAEXXZ  0
    _Decref             _Decref  UAEPAV_Facet_base@3@XZ  0
    _Getcat             _Getcat  SAIPAPBV123@PBV23@@Z  8
    _Incref             _Incref  UAEXXZ  0
`;

const LOCALE_ID = `
    ctor                ?0  QAE@I@Z  4
    value               ?B  QAEIXZ  0
    closure             ?_F  QAEXXZ  0
`;

const LOCIMP = `
    copyCtor            ?0  AAE@ABV012@@Z  4
    ctor                ?0  AAE@_N@Z  4
    dtor                ?1  MAE@XZ  0
    _Addfac             _Addfac  AAEXPAVfacet@23@I@Z  8
    addFacet            _Locimp_Addfac  CAXPAV123@PAVfacet@23@I@Z  12
    copyCtorOf          _Locimp_ctor  CAXPAV123@ABV123@@Z  8
    dtorOf              _Locimp_dtor  CAXPAV123@@Z  4
    _Makeloc            _Makeloc  CAPAV123@ABV_Locinfo@3@HPAV123@PBV23@@Z  16
    makeCopy            _New_Locimp  CAPAV123@ABV123@@Z  4
    makeNew             _New_Locimp  CAPAV123@_N@Z  4
`;

const LOCALE = `
    _Getgloballocale    _Getgloballocale  CAPAV_Locimp@12@XZ  0
    _Init               _Init  CAPAV_Locimp@12@_N@Z  4
    _Setgloballocale    _Setgloballocale  CAXPAX@Z  4
    classic             classic  SAABV12@XZ  0
    empty               empty  SA?AV12@XZ  4
    global              global  SA?AV12@ABV12@@Z  8
`;

const LOCINFO = `
    ctorCategory        ?0  QAE@HPBD@Z  8
    ctor                ?0  QAE@PBD@Z  4
    dtor                ?1  QAE@XZ  0
    closure             ?_F  QAEXXZ  0
    addCategory         _Addcats  QAEAAV12@HPBD@Z  8
    _Getcoll            _Getcoll  QBE?AU_Collvec@@XZ  4
    _Getctype           _Getctype  QBE?AU_Ctypevec@@XZ  4
    _Getcvt             _Getcvt  QBE?AU_Cvtvec@@XZ  4
    _Getdateorder       _Getdateorder  QBEHXZ  0
    _Getdays            _Getdays  QBEPBDXZ  0
    _Getfalse           _Getfalse  QBEPBDXZ  0
    _Getmonths          _Getmonths  QBEPBDXZ  0
    _Getname            _Getname  QBEPBDXZ  0
    _Gettrue            _Gettrue  QBEPBDXZ  0
    addCategoryOf       _Locinfo_Addcats  SAAAV12@PAV12@HPBD@Z  12
    ctorCategoryOf      _Locinfo_ctor  SAXPAV12@HPBD@Z  12
    ctorOf              _Locinfo_ctor  SAXPAV12@PBD@Z  8
    dtorOf              _Locinfo_dtor  SAXPAV12@@Z  4
    _W_Getdays          _W_Getdays  QBEPBGXZ  0
    _W_Getmonths        _W_Getmonths  QBEPBGXZ  0
`;

const LOCKIT = `
    ctorKind            ?0  QAE@H@Z  4
    ctor                ?0  QAE@XZ  0
    dtor                ?1  QAE@XZ  0
    ctorOf              _Lockit_ctor  CAXPAV12@@Z  4
    ctorKindOf          _Lockit_ctor  CAXPAV12@H@Z  8
    lockKind            _Lockit_ctor  SAXH@Z  4
    dtorOf              _Lockit_dtor  CAXPAV12@@Z  4
    unlockKind          _Lockit_dtor  SAXH@Z  4
`;

const yarn = (c: string): string => `
    copyCtor            ?0  QAE@ABV01@@Z  4
    ctorText            ?0  QAE@PB${c}@Z  4
    ctor                ?0  QAE@XZ  0
    dtor                ?1  QAE@XZ  0
    assign              ?4  QAEAAV01@ABV01@@Z  4
    assignText          ?4  QAEAAV01@PB${c}@Z  4
    c_str               _C_str  QBEPB${c}XZ  0
    empty               _Empty  QBE_NXZ  0
    dtor                _Tidy  AAEXXZ  0
    c_str               c_str  QBEPB${c}XZ  0
    empty               empty  QBE_NXZ  0
`;

const FACET_BASE = `
    ctor                ?0  QAE@ABV01@@Z  4
    ctor                ?0  QAE@XZ  0
    dtor                ?1  UAE@XZ  0
    assign              ?4  QAEAAV01@ABV01@@Z  4
`;

const STD = `
    openFile            _Fiopen  YAPAU_iobuf@@PBDHH@Z  12
    openFileWide        _Fiopen  YAPAU_iobuf@@PB_WHH@Z  12
    openFileWide        _Fiopen  YAPAU_iobuf@@PBGHH@Z  12
    _Syserror_map       _Syserror_map  YAPBDH@Z  4
    throwBadAlloc       _Xbad_alloc  YAXXZ  0
    throwBadFunction    _Xbad_function_call  YAXXZ  0
    throwInvalid        _Xinvalid_argument  YAXPBD@Z  4
    throwLength         _Xlength_error  YAXPBD@Z  4
    throwRange          _Xout_of_range  YAXPBD@Z  4
    throwOverflow       _Xoverflow_error  YAXPBD@Z  4
    throwRuntime        _Xruntime_error  YAXPBD@Z  4
    resetiosflags       resetiosflags  YA?AU?$_Smanip@H@1@H@Z  8
    setbase             setbase  YA?AU?$_Smanip@H@1@H@Z  8
    setiosflags         setiosflags  YA?AU?$_Smanip@H@1@H@Z  8
    setprecision        setprecision  YA?AU?$_Smanip@_J@1@_J@Z  12
    setw                setw  YA?AU?$_Smanip@_J@1@_J@Z  12
    uncaught            uncaught_exception  YA_NXZ  0
    uncaughtCount       uncaught_exceptions  YAHXZ  0
`;

/** `extern "C"` exports: name and argument bytes. */
const C_EXPORTS: Array<[string, number]> = [["_Query_perf_counter", 0], ["_Query_perf_frequency", 0], ["_Xtime_get_ticks", 0], ["_Thrd_id", 0]];

const numeric = (name: string, iterator: string) => (c: string): string => `?$${name}@${c}V?$${iterator}@${c}${traits(c)}@std@@@std@@`;

function characters(kind: string, code: CharCode): Msvcp140Export[] {
    const c = code.char;
    return [
        ...rows(`${kind}ios`, template("basic_ios")(c), IOS, code),
        ...rows(`${kind}streambuf`, template("basic_streambuf")(c), STREAMBUF, code),
        ...rows(`${kind}ostream`, template("basic_ostream")(c), OSTREAM, code),
        ...rows(`${kind}istream`, template("basic_istream")(c), ISTREAM, code),
        ...rows(`${kind}iostream`, template("basic_iostream")(c), IOSTREAM, code),
        ...rows(`${kind}num_get`, numeric("num_get", "istreambuf_iterator")(c), NUM_GET, code),
        ...rows(`${kind}num_put`, numeric("num_put", "ostreambuf_iterator")(c), NUM_PUT, code),
        ...rows(`${kind}yarn`, `?$_Yarn@${c}@std@@`, yarn(c)),
    ];
}

export const MSVCP140_EXPORTS: Msvcp140Export[] = [
    ...rows("ios_base", "ios_base@std@@", IOS_BASE),
    ...rows("ios_init", "Init@ios_base@std@@", IOS_INIT),
    ...characters("", NARROW),
    ...characters("w", WIDE),
    ...rows("ctype", "?$ctype@D@std@@", CTYPE_NARROW),
    ...rows("wctype", "?$ctype@_W@std@@", CTYPE_WIDE),
    ...rows("ctype_base", "ctype_base@std@@", CTYPE_BASE),
    ...rows("codecvt_base", "codecvt_base@std@@", CODECVT_BASE),
    ...rows("codecvt", "?$codecvt@DDU_Mbstatet@@@std@@", CODECVT_NARROW),
    ...rows("wcodecvt", "?$codecvt@_WDU_Mbstatet@@@std@@", CODECVT_WIDE),
    ...rows("facet", "facet@locale@std@@", FACET),
    ...rows("facet_base", "_Facet_base@std@@", FACET_BASE),
    ...rows("locale_id", "id@locale@std@@", LOCALE_ID),
    ...rows("locimp", "_Locimp@locale@std@@", LOCIMP),
    ...rows("locale", "locale@std@@", LOCALE),
    ...rows("locinfo", "_Locinfo@std@@", LOCINFO),
    ...rows("lockit", "_Lockit@std@@", LOCKIT),
    ...rows("std", "std@@", STD),
    ...C_EXPORTS.map(([name, bytes]) => ({ name, handler: `std.${name}`, bytes, cdecl: true })),
];
