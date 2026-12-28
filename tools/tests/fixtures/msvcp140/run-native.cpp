// Prints what conform.dll says on Windows: the expectation of the test.
#include <windows.h>
#include <stdio.h>
#include <string.h>
#include <fcntl.h>
#include <io.h>

int main(int argc, char** argv) {
    typedef int(__cdecl * Conform)(char*, int, const char*);
    HMODULE dll = LoadLibraryA(argv[1]);
    Conform conform = dll ? (Conform)GetProcAddress(dll, "conform") : NULL;
    if (!conform || argc < 3) { fprintf(stderr, "cannot load %s: %lu\n", argv[1], GetLastError()); return 1; }
    static char text[1 << 17];
    int size = conform(text, sizeof text, argv[2]);
    _setmode(_fileno(stdout), _O_BINARY);
    fwrite(text, 1, size, stdout);
    return 0;
}
