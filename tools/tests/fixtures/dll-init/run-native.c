#include <stdio.h>
#include <windows.h>

int main(void) {
    HMODULE test = LoadLibraryA("test.dll");
    const char *(*title)(unsigned) = (void *)GetProcAddress(test, "title"), *(*load)(const char *, int) = (void *)GetProcAddress(test, "load"), *name;
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
    for (unsigned i = 0; (name = title(i)) != 0; i++) printf("%s\n%s", name, load("a.dll", 2));
    return 0;
}