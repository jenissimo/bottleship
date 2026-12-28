#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include "draw-input.h"

#if defined(WWT_GAME) || defined(WWT_RESIZE)
extern HRESULT WINAPI entry(HWND window, UINT keys, UINT *out);
#else
extern HRESULT WINAPI entry(HWND window);
#endif

#ifdef WWT_GAME
static const WCHAR title[] = L"Lumen Drift";
static UINT held, pressed;

static UINT direction(WPARAM key) {
    if (key == VK_LEFT) return 1;
    if (key == VK_RIGHT) return 2;
    if (key == 'A') return 4;
    if (key == 'D') return 8;
    return 0;
}
#else
#ifdef WWT_INDEXED
static const WCHAR title[] = L"Direct3D indexed checkerboard";
#else
static const WCHAR title[] = L"Direct3D triangle";
#endif
#endif

static BOOL pump(HWND window) {
    MSG msg;
    while (PeekMessageW(&msg, NULL, 0, 0, PM_REMOVE)) {
        if (msg.message == WM_QUIT || msg.message == WM_CLOSE ||
            (msg.message == WM_KEYDOWN && msg.wParam == VK_ESCAPE)) return FALSE;
#ifdef WWT_GAME
        if (msg.message == WM_KEYDOWN) {
            held |= direction(msg.wParam);
            pressed |= held;
            if (msg.wParam == 'R' && !(msg.lParam & (1u << 30))) pressed |= 16;
        } else if (msg.message == WM_KEYUP) {
            held &= ~direction(msg.wParam);
        } else if (msg.message == WM_KILLFOCUS) {
            held = pressed = 0;
        }
#endif
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    // The built-in STATIC class may destroy the window synchronously.
    return IsWindow(window);
}

BOOL wait_for_frame(HWND window, const Vertex **vertices, UINT *count) {
    for (;;) {
        Sleep(16);
        if (!pump(window)) return FALSE;
#ifdef WWT_GAME
        const UINT input = held | pressed;
        pressed = 0;
        const UINT keys = (input & 3) | ((input >> 2) & 7);
        *count = game_step(keys, NULL, vertices);
        return TRUE;
#endif
    }
}

void WINAPI start(void) {
    HWND window = CreateWindowExW(0, L"STATIC", title, WS_OVERLAPPEDWINDOW | WS_VISIBLE,
        CW_USEDEFAULT, CW_USEDEFAULT, 512, 512, NULL, NULL, NULL, NULL);
    if (!window) ExitProcess(1);
    HRESULT hr = S_OK;
    if (pump(window)) {
#if defined(WWT_GAME) || defined(WWT_RESIZE)
        hr = entry(window, 4, NULL);
#else
        hr = entry(window);
#endif
    }
    if (IsWindow(window)) DestroyWindow(window);
    ExitProcess(FAILED(hr) ? (UINT)hr : 0);
}
