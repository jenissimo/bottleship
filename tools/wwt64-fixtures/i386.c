#define WIN32_LEAN_AND_MEAN
#include <windows.h>

_Static_assert(sizeof(void *) == 4, "The i386 regression probe requires a 32-bit target");

void __cdecl start(void) {
    HMODULE image = GetModuleHandleW(NULL);
    if (!image) ExitProcess(101);
    const IMAGE_DOS_HEADER *dos = (const IMAGE_DOS_HEADER *)image;
    if (dos->e_magic != IMAGE_DOS_SIGNATURE) ExitProcess(102);
    if (dos->e_lfanew < (LONG)sizeof(*dos) || dos->e_lfanew > 4096 - (LONG)sizeof(IMAGE_NT_HEADERS32)) {
        ExitProcess(103);
    }
    const IMAGE_NT_HEADERS32 *nt = (const IMAGE_NT_HEADERS32 *)((const BYTE *)image + dos->e_lfanew);
    if (nt->Signature != IMAGE_NT_SIGNATURE) ExitProcess(104);
    if (nt->FileHeader.Machine != IMAGE_FILE_MACHINE_I386) ExitProcess(105);
    if (nt->OptionalHeader.Magic != IMAGE_NT_OPTIONAL_HDR32_MAGIC) ExitProcess(106);
    Sleep(0);
    if (GetModuleHandleW(NULL) != image) ExitProcess(107);
    ExitProcess(0);
}
