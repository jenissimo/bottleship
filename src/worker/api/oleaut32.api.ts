import { ModuleDescriptor, FunctionDescriptor, ParameterDescriptor } from "./types";

const buildParams = (count: number): ParameterDescriptor[] => {
    const params: ParameterDescriptor[] = [];
    for (let i = 0; i < count; i++) {
        params.push({ name: `arg${i}`, type: "u32" });
    }
    return params;
};

const makeFunc = (name: string, argCount: number, overrides: Partial<FunctionDescriptor> = {}): FunctionDescriptor => ({
    ...overrides,
    name,
    ordinal: overrides.ordinal,
    params: overrides.params ?? buildParams(argCount),
    returnType: overrides.returnType ?? "u32",
    callingConvention: overrides.callingConvention ?? "stdcall",
});

// oleaut32.dll — OLE Automation (exports by ordinal)
// Ordinal mappings from Windows NT/2000 oleaut32.dll export table
export const oleaut32Module: ModuleDescriptor = {
    name: "oleaut32",
    functions: [
        // BSTR functions (ordinal + named alias)
        makeFunc("SysAllocString", 1, { ordinal: 2 }), // (LPCOLESTR) -> BSTR
        makeFunc("SysAllocStringLen", 2, { ordinal: 4 }), // (LPCOLESTR, UINT) -> BSTR
        makeFunc("SysReAllocStringLen", 3, { ordinal: 5 }), // (BSTR*, LPCOLESTR, UINT) -> BOOL
        makeFunc("SysFreeString", 1, { ordinal: 6 }), // (BSTR)
        makeFunc("SysStringLen", 1, { ordinal: 7 }), // (BSTR) -> UINT

        // VARIANT functions (ordinal + named alias)
        makeFunc("VariantInit", 1, { ordinal: 8 }), // (VARIANT*)
        makeFunc("VariantClear", 1, { ordinal: 9, onUnimplemented: "hresult" }), // (VARIANT*)
        makeFunc("VariantCopy", 2, { ordinal: 10, onUnimplemented: "hresult" }), // (VARIANT*, VARIANT*)
        makeFunc("VariantCopyInd", 2, { ordinal: 11, onUnimplemented: "hresult" }), // (VARIANT*, VARIANT*)
        makeFunc("VariantChangeType", 4, { ordinal: 12, onUnimplemented: "hresult" }),
        makeFunc("VariantChangeTypeEx", 5, { ordinal: 147, onUnimplemented: "hresult" }),

        // Active object registration (ordinal + named alias)
        makeFunc("RegisterActiveObject", 4, { ordinal: 33, onUnimplemented: "hresult" }),
        makeFunc("RevokeActiveObject", 2, { ordinal: 34, onUnimplemented: "hresult" }),

        makeFunc("SafeArrayAllocDescriptor", 2, { ordinal: 36, onUnimplemented: "hresult" }),
        makeFunc("SafeArrayDestroyData", 1, { ordinal: 39, onUnimplemented: "hresult" }),
        makeFunc("SafeArrayRedim", 2, { ordinal: 40, onUnimplemented: "hresult" }),
        makeFunc("SafeArraySetIID", 2, { ordinal: 57, onUnimplemented: "hresult" }),
        makeFunc("SafeArrayGetIID", 2, { ordinal: 67, onUnimplemented: "hresult" }),
        makeFunc("SafeArrayAllocDescriptorEx", 3, { ordinal: 41, onUnimplemented: "hresult" }),
        makeFunc("SafeArrayAllocData", 1, { ordinal: 37, onUnimplemented: "hresult" }),
        makeFunc("SafeArrayDestroyDescriptor", 1, { ordinal: 38, onUnimplemented: "hresult" }),

        // SafeArray. Ordinals 15-26 are contiguous in the export table and are all declared,
        // because one unbindable ordinal import fails the whole PE load. Each is aliased to the
        // named implementation in oleaut32-safearray.ts.
        makeFunc("SafeArrayGetElemsize", 1, { ordinal: 18 }),
        makeFunc("SafeArrayLock", 1, { ordinal: 21 }),
        makeFunc("SafeArrayUnlock", 1, { ordinal: 22 }),
        makeFunc("SafeArrayCreate", 3, { ordinal: 15 }),
        makeFunc("SafeArrayDestroy", 1, { ordinal: 16 }),
        makeFunc("SafeArrayGetDim", 1, { ordinal: 17 }),
        makeFunc("SafeArrayGetLBound", 3, { ordinal: 20 }),
        makeFunc("SafeArrayGetUBound", 3, { ordinal: 19 }),
        makeFunc("SafeArrayAccessData", 2, { ordinal: 23 }),
        makeFunc("SafeArrayUnaccessData", 1, { ordinal: 24 }),
        makeFunc("SafeArrayGetElement", 3, { ordinal: 25 }),
        makeFunc("SafeArrayPutElement", 3, { ordinal: 26 }),
        makeFunc("SafeArrayPtrOfIndex", 3, { ordinal: 148 }),

        // Type library (ordinal + named alias)
        makeFunc("LoadTypeLib", 2, { ordinal: 161, onUnimplemented: "hresult" }),
        makeFunc("LoadRegTypeLib", 5, { ordinal: 162, onUnimplemented: "hresult" }),
        makeFunc("RegisterTypeLib", 3, { ordinal: 163, onUnimplemented: "hresult" }),

        // Variant conversion functions
        makeFunc("VarBstrCat", 3, { ordinal: 313, onUnimplemented: "hresult" }),
        makeFunc("VarBstrCmp", 4, { ordinal: 314, onUnimplemented: "hresult" }),
        makeFunc("VarParseNumFromStr", 5, { ordinal: 46, onUnimplemented: "hresult" }),
        makeFunc("VarNumFromParseNum", 4, { ordinal: 47, onUnimplemented: "hresult" }),
        makeFunc("VarI2FromStr", 4, { ordinal: 54, onUnimplemented: "hresult" }),
        makeFunc("VarI4FromStr", 4, { ordinal: 64, onUnimplemented: "hresult" }),
        makeFunc("VarR4FromStr", 4, { ordinal: 74, onUnimplemented: "hresult" }),
        makeFunc("VarR8FromStr", 4, { ordinal: 84, onUnimplemented: "hresult" }),
        makeFunc("VarBstrFromI2", 4, { ordinal: 109, onUnimplemented: "hresult" }),
        makeFunc("VarUI4FromStr", 4, { ordinal: 277, onUnimplemented: "hresult" }),
        makeFunc("VarUI1FromStr", 4, { ordinal: 136, onUnimplemented: "hresult" }),
        makeFunc("VarBstrFromUI1", 4, { ordinal: 108 }),
        makeFunc("VarBstrFromR8", 5, { ordinal: 112, onUnimplemented: "hresult" }),
        makeFunc("VarBstrFromI4", 4, { ordinal: 110 }),

        // Variant arithmetic / comparison
        makeFunc("VarAdd", 3, { ordinal: 141 }),
        makeFunc("VarSub", 3, { ordinal: 159 }),
        makeFunc("VarMul", 3, { ordinal: 156 }),
        makeFunc("VarDiv", 3, { ordinal: 143 }),
        makeFunc("VarMod", 3, { ordinal: 155 }),
        makeFunc("VarIdiv", 3, { ordinal: 153 }),
        makeFunc("VarAnd", 3, { ordinal: 142 }),
        makeFunc("VarOr", 3, { ordinal: 157 }),
        makeFunc("VarXor", 3, { ordinal: 167 }),
        makeFunc("VarNeg", 2, { ordinal: 173 }),
        makeFunc("VarNot", 2, { ordinal: 174 }),
        makeFunc("VarCmp", 4, { ordinal: 176 }),
        makeFunc("VarBstrFromBool", 4, { ordinal: 116 }),
        makeFunc("VarBoolFromStr", 4, { ordinal: 125 }),
        makeFunc("VarCyFromStr", 4, { ordinal: 104 }),
        makeFunc("VarBstrFromCy", 5, { ordinal: 113 }),

        // Error info (ordinal + named alias)
        makeFunc("GetErrorInfo", 2, { ordinal: 200, onUnimplemented: "hresult" }),
        makeFunc("SetErrorInfo", 2, { ordinal: 201, onUnimplemented: "hresult" }),
        makeFunc("CreateErrorInfo", 1, { ordinal: 202, onUnimplemented: "hresult" }),

        // BSTR byte-length functions
        makeFunc("SysStringByteLen", 1, { ordinal: 149 }), // (BSTR) -> UINT
        makeFunc("SysAllocStringByteLen", 2, { ordinal: 150 }), // (LPCSTR, UINT) -> BSTR

        // Dispatch
        makeFunc("DispGetParam", 5, { ordinal: 28, onUnimplemented: "hresult" }),
        makeFunc("DispInvoke", 8, { ordinal: 30, onUnimplemented: "hresult" }),
        makeFunc("DispCallFunc", 8, { ordinal: 146, onUnimplemented: "hresult" }),

        // OLE create helpers
        makeFunc("OleCreateFontIndirect", 3, { ordinal: 420, onUnimplemented: "hresult" }),
        makeFunc("OleCreatePictureIndirect", 4, { ordinal: 419, onUnimplemented: "hresult" }),
        makeFunc("OleCreatePropertyFrame", 11, { ordinal: 417, onUnimplemented: "hresult" }),
        makeFunc("OleLoadPicture", 5, { ordinal: 418, onUnimplemented: "hresult" }),
        makeFunc("OleLoadPictureEx", 8, { ordinal: 401, onUnimplemented: "hresult" }),
        makeFunc("OleSavePictureFile", 2, { ordinal: 423, onUnimplemented: "hresult" }),
        makeFunc("OleLoadPicturePath", 6, { ordinal: 424, onUnimplemented: "hresult" }),
        makeFunc("OleIconToCursor", 2, { ordinal: 415 }),
        makeFunc("OleTranslateColor", 3, { ordinal: 421, onUnimplemented: "hresult" }),

        // Type info
        makeFunc("CreateDispTypeInfo", 3, { ordinal: 31, onUnimplemented: "hresult" }),
        makeFunc("CreateStdDispatch", 4, { ordinal: 32, onUnimplemented: "hresult" }),
        makeFunc("LoadTypeLibEx", 3, { ordinal: 183, onUnimplemented: "hresult" }),
        makeFunc("UnRegisterTypeLib", 5, { ordinal: 186, onUnimplemented: "hresult" }),
        makeFunc("QueryPathOfRegTypeLib", 5, { ordinal: 164, onUnimplemented: "hresult" }),

        // Misc
        makeFunc("OaBuildVersion", 0, { ordinal: 170 }),
        makeFunc("DosDateTimeToVariantTime", 3, { ordinal: 14 }),
        makeFunc("VariantTimeToDosDateTime", 4, { ordinal: 13 }), // (DATE, USHORT*, USHORT*)
        makeFunc("SystemTimeToVariantTime", 2, { ordinal: 184 }),
        makeFunc("VariantTimeToSystemTime", 3, { ordinal: 185 }),
        makeFunc("VarDateFromUdate", 3, { ordinal: 330, onUnimplemented: "hresult" }),
        makeFunc("VarUdateFromDate", 4, { ordinal: 331, onUnimplemented: "hresult" }),
        makeFunc("VarDateFromStr", 4, { ordinal: 94, onUnimplemented: "hresult" }),
        makeFunc("VarBstrFromDate", 5, { ordinal: 114, onUnimplemented: "hresult" }), // (DATE, LCID, ULONG, BSTR*)
        makeFunc("VarFormat", 6, { ordinal: 87, onUnimplemented: "hresult" }),
    ]
};
