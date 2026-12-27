#define UNICODE
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#define CHECK(condition, code) do { if (!(condition)) ExitProcess(code); } while (0)

typedef DWORD (WINAPI *ThreadIdProc)(void);
typedef struct Probe {
    HINSTANCE instance;
    DWORD thread;
    HWND window;
    UINT stage;
} Probe;

static Probe *active;
static ThreadIdProc current_thread;
static MSG dispatch = {
    .message = WM_APP + 17,
    .wParam = 0x1122334455667788ull,
    .lParam = -0x123456789abcdefll,
};
static const LRESULT reply = 0x76543210abcdef01ll;

static void check_modules(void) {
    HMODULE kernel = GetModuleHandleW(L"KERNEL32.DLL");
    CHECK(kernel, 1);
    current_thread = (ThreadIdProc)GetProcAddress(kernel, "GetCurrentThreadId");
    CHECK(current_thread && current_thread() == GetCurrentThreadId(), 2);

    // No static import of the test DLL. Avoid assuming the native host has
    // not already loaded it, and never call a function after the final free.
    HMODULE prior = GetModuleHandleW(L"d3d10_1.dll");
    HMODULE first = LoadLibraryW(L"d3d10_1.dll");
    CHECK(first, 3);
    HMODULE second = LoadLibraryW(L"D3D10_1");
    CHECK(second == first, 4);
    WCHAR path[MAX_PATH];
    const DWORD length = GetModuleFileNameW(first, path, MAX_PATH);
    CHECK(length && length < MAX_PATH && !path[length], 5);
    FARPROC symbol = GetProcAddress(first, "D3D10CreateDevice1");
    CHECK(symbol, 6);
    CHECK(!GetProcAddress(second, "MissingProbeSymbol") && GetLastError() == ERROR_PROC_NOT_FOUND, 7);
    CHECK(FreeLibrary(second), 8);
    CHECK(GetModuleHandleW(L"d3d10_1.dll") == first, 9);
    CHECK(GetProcAddress(first, "D3D10CreateDevice1") == symbol, 10);
    CHECK(FreeLibrary(first), 11);
    CHECK(GetModuleHandleW(L"d3d10_1.dll") == prior, 12);
}

static LRESULT CALLBACK window_proc(HWND window, UINT message, WPARAM wp, LPARAM lp) {
    Probe *p = active;
    switch (message) {
    case WM_NCCREATE: {
        const CREATESTRUCTW *create = (const CREATESTRUCTW *)lp;
        CHECK(p->stage == 0 && window, 20);
        CHECK(create && create->lpCreateParams == p && create->hInstance == p->instance, 21);
        p->window = window;
        Sleep(0);
        CHECK(current_thread() == p->thread, 22);
        CHECK(create->lpCreateParams == p && create->cx == 64 && create->cy == 64, 23);
        p->stage = 1;
        const LRESULT result = DefWindowProcW(window, message, wp, lp);
        CHECK(result, 24);
        return result;
    }
    case WM_CREATE: {
        const CREATESTRUCTW *create = (const CREATESTRUCTW *)lp;
        CHECK(p->stage == 1 && window == p->window, 30);
        CHECK(create && create->lpCreateParams == p && create->hInstance == p->instance, 31);
        p->stage = 2;
        const LRESULT result = DefWindowProcW(window, message, wp, lp);
        CHECK(result == 0, 32);
        return result;
    }
    case WM_APP + 17:
        CHECK(p->stage == 2 && window == p->window, 40);
        Sleep(0);
        CHECK(wp == dispatch.wParam && lp == dispatch.lParam, 41);
        CHECK(current_thread() == p->thread, 42);
        p->stage = 3;
        return reply;
    case WM_DESTROY:
        CHECK(p->stage == 3 && window == p->window, 50);
        p->stage = 4;
        break;
    case WM_NCDESTROY:
        CHECK(p->stage == 4 && window == p->window, 51);
        p->stage = 5;
        break;
    }
    return DefWindowProcW(window, message, wp, lp);
}

void WINAPI start(void) {
    check_modules();
    static WNDCLASSEXW wc = {
        .cbSize = sizeof(WNDCLASSEXW),
        .lpfnWndProc = window_proc,
        .lpszClassName = L"Win64CallbackProbe",
    };
    wc.hInstance = GetModuleHandleW(NULL);
    CHECK(wc.hInstance, 13);
    const ATOM atom = RegisterClassExW(&wc);
    CHECK(atom, 14);
    Probe probe = {wc.hInstance, GetCurrentThreadId(), NULL, 0};
    active = &probe;
    HWND window = CreateWindowExW(0, MAKEINTATOM(atom), L"Callback probe", WS_POPUP,
        0, 0, 64, 64, NULL, NULL, wc.hInstance, &probe);
    CHECK(window && IsWindow(window), 15);
    CHECK(probe.window == window && probe.stage == 2, 16);
    dispatch.hwnd = window;
    CHECK(DispatchMessageW(&dispatch) == reply && probe.stage == 3, 43);
    CHECK(DestroyWindow(window), 52);
    CHECK(probe.stage == 5 && !IsWindow(window), 53);
    ExitProcess(0);
}
