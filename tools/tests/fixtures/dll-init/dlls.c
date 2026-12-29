// Three DLLs from one source: test.dll (PROGRAM) loads and unloads a.dll, which imports b.dll.
// What DllMain of a and b does for a reason comes from the case that test.dll runs, and every
// step leaves a line, so that the same cases can run on Windows and in the emulator.
#include <windows.h>

enum { RETURN_TRUE, ACCESS_VIOLATION, ILLEGAL_INSTRUCTION, CPP_EXCEPTION, BREAKPOINT, RETURN_FALSE, RETURN_256, OWN_HANDLER, CALL_MISSING };
typedef EXCEPTION_DISPOSITION (__cdecl *Handler)(EXCEPTION_RECORD *, void *, CONTEXT *, void *);

#ifdef PROGRAM

typedef struct { const char *title; signed char a[4], b[4]; } Case;     // actions by reason: detach, attach
static const Case cases[] = {
    { "a: access violation in attach", { 0, ACCESS_VIOLATION } },
    { "a: illegal instruction in attach", { 0, ILLEGAL_INSTRUCTION } },
    { "a: C++ exception in attach", { 0, CPP_EXCEPTION } },
    { "a: breakpoint in attach", { 0, BREAKPOINT } },
    { "a: FALSE from attach", { 0, RETURN_FALSE } },
    { "a: only the low byte of the result counts", { 0, RETURN_256 } },
    { "a: exception in attach and in detach", { ACCESS_VIOLATION, ACCESS_VIOLATION } },
    { "a: FALSE from attach, exception in detach", { ACCESS_VIOLATION, RETURN_FALSE } },
    { "b: access violation in attach", { 0 }, { 0, ACCESS_VIOLATION } },
    { "b: FALSE from attach", { 0 }, { 0, RETURN_FALSE } },
    { "nothing special" },
    { "a: handles its exception itself", { 0, OWN_HANDLER } },
    { "a: exception in detach", { ACCESS_VIOLATION } },
};
static Case now;
static char text[4096], *end = text;

__declspec(dllexport) void note(const char *line) { while (*line) *end++ = *line++; *end = 0; }
__declspec(dllexport) int action(int letter, int reason) { return (letter == 'a' ? now.a : now.b)[reason]; }

static void number(unsigned value) {
    char digits[12], *at = digits + 11;
    *at = 0;
    do *--at = (char)('0' + value % 10); while (value /= 10);
    note(at);
}

static EXCEPTION_DISPOSITION __cdecl programHandler(EXCEPTION_RECORD *record, void *frame, CONTEXT *context, void *dispatcher) {
    note("  the program sees the exception\n");
    return ExceptionContinueSearch;
}

static void answer(const char *what, unsigned result) {
    DWORD error = GetLastError();
    note("  "); note(what); note(result ? " succeeds" : " fails, error ");
    if (!result) number(error);
    note(GetModuleHandleA("a.dll") ? ", a is loaded" : ", a is not loaded");
    // Whether FreeLibrary of a takes b with it is another matter.
    if (!result) note(GetModuleHandleA("b.dll") ? ", b is loaded" : ", b is not loaded");
    note("\n");
}

__declspec(dllexport) const char *load(const char *name, int times) {
    Handler handler = programHandler;
    HMODULE module;
    *(end = text) = 0;
    __asm { push handler
            push dword ptr fs:[0]
            mov fs:[0], esp }
    while (times--) {
        SetLastError(5);
        module = LoadLibraryA(name);
        answer("LoadLibrary", module != 0);
        if (module) { SetLastError(5); answer("FreeLibrary", FreeLibrary(module)); }
    }
    __asm { mov esp, fs:[0]
            pop dword ptr fs:[0]
            add esp, 4 }
    return text;
}

__declspec(dllexport) const char *title(unsigned index) {
    if (index >= sizeof cases / sizeof *cases) return 0;
    now = cases[index];
    return now.title;
}

#else

__declspec(dllimport) void note(const char *line);
__declspec(dllimport) int action(int letter, int reason);
#ifdef USES_B
__declspec(dllimport) int inB(void);
__declspec(dllexport) int inA(void) { return inB(); }
#else
__declspec(dllexport) int inB(void) { return 1; }
#endif
#ifdef MISSING
__declspec(dllimport) void NoSuchFunction(void);
#endif

static int own;

static EXCEPTION_DISPOSITION __cdecl dllHandler(EXCEPTION_RECORD *record, void *frame, CONTEXT *context, void *dispatcher) {
    if (record->ExceptionFlags & (EXCEPTION_UNWINDING | EXCEPTION_EXIT_UNWIND)) note("    " LETTER " unwinds\n");
    else if (own) { context->Eip += 2; return ExceptionContinueExecution; }
    return ExceptionContinueSearch;
}

BOOL WINAPI DllMain(HINSTANCE module, DWORD reason, void *reserved) {
    static const ULONG_PTR thrown[3] = { 0x19930520 };
    Handler handler = dllHandler;
    int result = TRUE, what;
    if (reason > DLL_PROCESS_ATTACH) return TRUE;
    note("    " LETTER); note(reason ? " attach\n" : " detach\n");
#ifdef MISSING
    what = reason ? CALL_MISSING : RETURN_TRUE;
#else
    what = action(*LETTER, reason);
#endif
    __asm { push handler
            push dword ptr fs:[0]
            mov fs:[0], esp }
    switch (what) {
    case ACCESS_VIOLATION: __asm { xor eax, eax
                                   mov [eax], eax } break;
    case OWN_HANDLER: own = 1;
    case ILLEGAL_INSTRUCTION: __asm { ud2 } break;
    case CPP_EXCEPTION: RaiseException(0xe06d7363, EXCEPTION_NONCONTINUABLE, 3, thrown); break;
    case BREAKPOINT: __asm { int 3 } break;
    case RETURN_FALSE: result = 0; break;
    case RETURN_256: result = 256; break;
#ifdef MISSING
    case CALL_MISSING: NoSuchFunction(); break;
#endif
    }
    own = 0;
    __asm { mov esp, fs:[0]
            pop dword ptr fs:[0]
            add esp, 4 }
    return result;
}

#endif