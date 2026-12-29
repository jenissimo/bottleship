// DXGI from its own DLL: an adapter that the program enumerates, the closest display mode, full screen and back.
// F switches between full screen and the window, Escape ends. The exit code names the check that failed.
#define WIN32_LEAN_AND_MEAN
#define COBJMACROS
#include <windows.h>
#include <d3d11.h>

enum { WINDOW_WIDTH = 300, WINDOW_HEIGHT = 200, SCREEN_WIDTH = 640, SCREEN_HEIGHT = 480 };

static HWND window;
static IDXGIFactory1 *factory;
static IDXGIAdapter1 *adapter;
static IDXGIOutput *output;
static ID3D11Device *device;
static ID3D11DeviceContext *context;
static IDXGISwapChain *chain;
static ID3D11RenderTargetView *view;
static DXGI_SWAP_CHAIN_DESC desc;
static DXGI_MODE_DESC wanted;
static int desktop;

static void check(BOOL right, UINT step) {
    if (!right) ExitProcess(step);
}
static void done(HRESULT hr, UINT step) {
    check(SUCCEEDED(hr), step);
}

static void resize(void) {
    ID3D11Texture2D *back;
    if (view) ID3D11RenderTargetView_Release(view);
    done(IDXGISwapChain_ResizeBuffers(chain, 0, 0, 0, DXGI_FORMAT_UNKNOWN, DXGI_SWAP_CHAIN_FLAG_ALLOW_MODE_SWITCH), 20);
    done(IDXGISwapChain_GetBuffer(chain, 0, &IID_ID3D11Texture2D, (void **)&back), 21);
    done(ID3D11Device_CreateRenderTargetView(device, (ID3D11Resource *)back, NULL, &view), 22);
    ID3D11Texture2D_Release(back);
}

// Full screen takes the mode closest to the back buffer, so that gets its size first.
static void show(BOOL full) {
    BOOL now;
    RECT client;
    wanted.Width = full ? SCREEN_WIDTH : WINDOW_WIDTH;
    wanted.Height = full ? SCREEN_HEIGHT : WINDOW_HEIGHT;
    if (full) {
        done(IDXGISwapChain_ResizeTarget(chain, &wanted), 28);
        resize();
    }
    done(IDXGISwapChain_SetFullscreenState(chain, full, NULL), 30);
    if (!full) done(IDXGISwapChain_ResizeTarget(chain, &wanted), 29);
    done(IDXGISwapChain_GetFullscreenState(chain, &now, NULL), 31);
    check(now == full, 32);
    check(GetSystemMetrics(SM_CXSCREEN) == (full ? SCREEN_WIDTH : desktop), 33);
    GetClientRect(window, &client);
    check(client.right == (full ? SCREEN_WIDTH : WINDOW_WIDTH) && client.bottom == (full ? SCREEN_HEIGHT : WINDOW_HEIGHT), 34);
    resize();
    done(IDXGISwapChain_GetDesc(chain, &desc), 35);
    check((LONG)desc.BufferDesc.Width == client.right && (LONG)desc.BufferDesc.Height == client.bottom && desc.Windowed == !full, 36);
}

static BOOL pump(BOOL *full) {
    MSG msg;
    while (PeekMessageW(&msg, NULL, 0, 0, PM_REMOVE)) {
        if (msg.message == WM_KEYDOWN && msg.wParam == VK_ESCAPE) return FALSE;
        if (msg.message == WM_KEYDOWN && msg.wParam == 'F') show(*full = !*full);
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    return TRUE;
}

void WINAPI start(void) {
    static const float colors[2][4] = { { 0, 0, 1, 1 }, { 0, 1, 0, 1 } };
    BOOL full = TRUE;
    desktop = GetSystemMetrics(SM_CXSCREEN);
    window = CreateWindowExW(0, L"STATIC", L"DXGI full screen", WS_POPUP | WS_VISIBLE, 40, 30, WINDOW_WIDTH, WINDOW_HEIGHT, NULL, NULL, NULL, NULL);
    check(window != NULL, 1);
    done(CreateDXGIFactory1(&IID_IDXGIFactory1, (void **)&factory), 2);
    done(IDXGIFactory1_EnumAdapters1(factory, 0, &adapter), 3);
    done(IDXGIAdapter1_EnumOutputs(adapter, 0, &output), 4);
    wanted.Width = SCREEN_WIDTH + 1;
    wanted.Height = SCREEN_HEIGHT - 1;
    wanted.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    done(IDXGIOutput_FindClosestMatchingMode(output, &wanted, &desc.BufferDesc, NULL), 5);
    check(desc.BufferDesc.Width == SCREEN_WIDTH && desc.BufferDesc.Height == SCREEN_HEIGHT, 6);

    done(D3D11CreateDevice((IDXGIAdapter *)adapter, D3D_DRIVER_TYPE_UNKNOWN, NULL, 0, NULL, 0, D3D11_SDK_VERSION, &device, NULL, &context), 7);
    desc.SampleDesc.Count = 1;
    desc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
    desc.BufferCount = 1;
    desc.OutputWindow = window;
    desc.Windowed = TRUE;
    desc.Flags = DXGI_SWAP_CHAIN_FLAG_ALLOW_MODE_SWITCH;
    done(IDXGIFactory1_CreateSwapChain(factory, (IUnknown *)device, &desc, &chain), 8);
    done(IDXGIFactory1_MakeWindowAssociation(factory, window, DXGI_MWA_NO_ALT_ENTER), 9);

    show(full);
    while (pump(&full)) {
        ID3D11DeviceContext_ClearRenderTargetView(context, view, colors[full]);
        done(IDXGIOutput_WaitForVBlank(output), 40);
        done(IDXGISwapChain_Present(chain, 1, 0), 41);
    }
    if (full) show(FALSE);

    IDXGIAdapter1_Release(adapter);
    ID3D11RenderTargetView_Release(view);
    IDXGISwapChain_Release(chain);
    ID3D11DeviceContext_Release(context);
    ID3D11Device_Release(device);
    IDXGIOutput_Release(output);
    check(IDXGIFactory1_Release(factory) == 0, 50);
    DestroyWindow(window);
    ExitProcess(0);
}
