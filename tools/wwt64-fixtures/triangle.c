// The harness supplies an HWND in RCX and reads the HRESULT from EAX.
#define WIN32_LEAN_AND_MEAN
#define COBJMACROS
#include <windows.h>
#if D3D_VERSION == 110
#include <d3d11.h>
#define DESC(name) D3D11_##name
#define OBJECT(name) ID3D11##name
#define DEVICE(name) ID3D11Device_##name
#define CONTEXT(name) ID3D11DeviceContext_##name
#define TEXTURE_IID IID_ID3D11Texture2D
typedef ID3D11Device Device;
#else
#include <d3d10_1.h>
#define DESC(name) D3D10_##name
#define OBJECT(name) ID3D10##name
#define CONTEXT(name) DEVICE(name)
#define TEXTURE_IID IID_ID3D10Texture2D
#if D3D_VERSION == 101
#define DEVICE(name) ID3D10Device1_##name
typedef ID3D10Device1 Device;
#elif D3D_VERSION == 100
#define DEVICE(name) ID3D10Device_##name
typedef ID3D10Device Device;
#else
#error Unsupported D3D_VERSION
#endif
#endif

#include "vertex.h"
#include "pixel.h"
#include "draw-input.h"
#ifdef WWT_INDEXED
#include "indexed-input.h"
#endif

#ifdef WWT_STANDALONE
extern BOOL wait_for_frame(HWND window, const Vertex **vertices, UINT *count);
#endif

#ifdef NATIVE_ORACLE
extern HRESULT capture_frame(IUnknown *back);
#else
int _fltused = 0;
#endif

static const DESC(INPUT_ELEMENT_DESC) elements[] = {
    {"POSITION", 0, DXGI_FORMAT_R32G32B32A32_FLOAT, 0,  0, DESC(INPUT_PER_VERTEX_DATA), 0},
    {"COLOR",    0, DXGI_FORMAT_R32G32B32A32_FLOAT, 0, 16, DESC(INPUT_PER_VERTEX_DATA), 0},
};

static const DESC(VIEWPORT) viewport = {0, 0, 64, 64, 0, 1};
static const float clear_color[] = {0.125f, 0.25f, 0.5f, 1};
static const UINT stride = sizeof(Vertex), offset = 0;

#define TRY(call) do { hr = (call); if (FAILED(hr)) goto done; } while (0)
#define RELEASE(obj) do { if (obj) IUnknown_Release((IUnknown *)(obj)); } while (0)

#ifdef WWT_RESIZE
#include "resize.h"
#endif

static HRESULT render(HWND window, const Vertex *vertices, UINT count, UINT *resize_results) {
    HRESULT hr;
    IDXGISwapChain *swap = NULL;
    Device *device = NULL;
    OBJECT(Texture2D) *back = NULL;
    OBJECT(RenderTargetView) *view = NULL;
    OBJECT(VertexShader) *vs = NULL;
    OBJECT(PixelShader) *ps = NULL;
    OBJECT(InputLayout) *layout = NULL;
    OBJECT(Buffer) *buffer = NULL;
    OBJECT(DepthStencilView) *dsv = NULL;
#ifdef WWT_INDEXED
    OBJECT(Buffer) *index_buffer = NULL;
    OBJECT(Buffer) *constants = NULL;
    OBJECT(Texture2D) *texture = NULL;
    OBJECT(Texture2D) *depth = NULL;
    OBJECT(ShaderResourceView) *srv = NULL;
    OBJECT(SamplerState) *sampler = NULL;
#endif
    DXGI_SWAP_CHAIN_DESC desc = {
        .BufferDesc = {.Width = 64, .Height = 64, .RefreshRate = {0, 1}, .Format = DXGI_FORMAT_R8G8B8A8_UNORM},
        .SampleDesc = {1, 0},
        .BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT,
        .BufferCount = 1,
        .OutputWindow = window,
        .Windowed = TRUE,
        .SwapEffect = DXGI_SWAP_EFFECT_DISCARD,
    };
#ifdef WWT_RESIZE
    desc.BufferDesc.Width = desc.BufferDesc.Height = 32;
#endif
#if D3D_VERSION == 110
    ID3D11DeviceContext *context = NULL;
    TRY(D3D11CreateDeviceAndSwapChain(NULL, D3D_DRIVER_TYPE_HARDWARE, NULL, 0, NULL, 0,
        D3D11_SDK_VERSION, &desc, &swap, &device, NULL, &context));
#else
#if D3D_VERSION == 101
    TRY(D3D10CreateDeviceAndSwapChain1(NULL, D3D10_DRIVER_TYPE_HARDWARE, NULL, 0,
        D3D10_FEATURE_LEVEL_10_1, D3D10_1_SDK_VERSION, &desc, &swap, &device));
#else
    TRY(D3D10CreateDeviceAndSwapChain(NULL, D3D10_DRIVER_TYPE_HARDWARE, NULL, 0,
        D3D10_SDK_VERSION, &desc, &swap, &device));
#endif
    Device *context = device;
#endif
#ifdef WWT_RESIZE
    TRY(probe_resize(swap, device, context, resize_results));
#endif
    TRY(IDXGISwapChain_GetBuffer(swap, 0, &TEXTURE_IID, (void **)&back));
#ifdef WWT_RESIZE
    TRY(check_back(back, 64));
#endif
    TRY(DEVICE(CreateRenderTargetView)(device, (OBJECT(Resource) *)back, NULL, &view));
#if D3D_VERSION == 110
    TRY(DEVICE(CreateVertexShader)(device, vertex_code, sizeof(vertex_code), NULL, &vs));
    TRY(DEVICE(CreatePixelShader)(device, pixel_code, sizeof(pixel_code), NULL, &ps));
#else
    TRY(DEVICE(CreateVertexShader)(device, vertex_code, sizeof(vertex_code), &vs));
    TRY(DEVICE(CreatePixelShader)(device, pixel_code, sizeof(pixel_code), &ps));
#endif
    TRY(DEVICE(CreateInputLayout)(device, elements, 2, vertex_code, sizeof(vertex_code), &layout));
#ifdef WWT_INDEXED
    TRY(DEVICE(CreateBuffer)(device, &index_desc, &index_data, &index_buffer));
    TRY(DEVICE(CreateBuffer)(device, &constant_desc, &constant_data, &constants));
    TRY(DEVICE(CreateTexture2D)(device, &checker_desc, &checker_data, &texture));
    TRY(DEVICE(CreateShaderResourceView)(device, (OBJECT(Resource) *)texture, NULL, &srv));
    TRY(DEVICE(CreateSamplerState)(device, &sampler_desc, &sampler));
    TRY(DEVICE(CreateTexture2D)(device, &depth_desc, NULL, &depth));
    TRY(DEVICE(CreateDepthStencilView)(device, (OBJECT(Resource) *)depth, NULL, &dsv));
#endif
    for (;;) {
        const DESC(BUFFER_DESC) buffer_desc = {
            .ByteWidth = count * sizeof(Vertex),
            .Usage = DESC(USAGE_IMMUTABLE),
            .BindFlags = DESC(BIND_VERTEX_BUFFER),
        };
        const DESC(SUBRESOURCE_DATA) initial = {.pSysMem = vertices};
        TRY(DEVICE(CreateBuffer)(device, &buffer_desc, &initial, &buffer));
        CONTEXT(OMSetRenderTargets)(context, 1, &view, dsv);
        CONTEXT(RSSetViewports)(context, 1, &viewport);
        CONTEXT(ClearRenderTargetView)(context, view, clear_color);
        CONTEXT(IASetInputLayout)(context, layout);
        CONTEXT(IASetVertexBuffers)(context, 0, 1, &buffer, &stride, &offset);
        CONTEXT(IASetPrimitiveTopology)(context, DESC(PRIMITIVE_TOPOLOGY_TRIANGLELIST));
#if D3D_VERSION == 110
        CONTEXT(VSSetShader)(context, vs, NULL, 0);
        CONTEXT(PSSetShader)(context, ps, NULL, 0);
#else
        CONTEXT(VSSetShader)(context, vs);
        CONTEXT(PSSetShader)(context, ps);
#endif
#ifdef WWT_INDEXED
        CONTEXT(ClearDepthStencilView)(context, dsv, DESC(CLEAR_DEPTH), 1.0f, 0);
        CONTEXT(IASetIndexBuffer)(context, index_buffer, DXGI_FORMAT_R16_UINT, 2);
        CONTEXT(VSSetConstantBuffers)(context, 0, 1, &constants);
        CONTEXT(PSSetShaderResources)(context, 0, 1, &srv);
        CONTEXT(PSSetSamplers)(context, 0, 1, &sampler);
        CONTEXT(DrawIndexed)(context, 12, 1, -1);
#else
        CONTEXT(Draw)(context, count, 0);
#endif
#ifdef NATIVE_ORACLE
        TRY(capture_frame((IUnknown *)back));
#endif
        TRY(IDXGISwapChain_Present(swap, 0, 0));
#ifdef WWT_STANDALONE
        if (!wait_for_frame(window, &vertices, &count)) break;
        if (!count) { hr = E_FAIL; break; }
        RELEASE(buffer);
        buffer = NULL;
#else
        break;
#endif
    }

done:
    RELEASE(buffer);
#ifdef WWT_INDEXED
    RELEASE(dsv);
    RELEASE(depth);
    RELEASE(sampler);
    RELEASE(srv);
    RELEASE(texture);
    RELEASE(constants);
    RELEASE(index_buffer);
#endif
    RELEASE(layout);
    RELEASE(ps);
    RELEASE(vs);
    RELEASE(view);
    RELEASE(back);
#if D3D_VERSION == 110
    RELEASE(context);
#endif
    RELEASE(swap);
    RELEASE(device);
    return hr;
}

#ifdef WWT_GAME
HRESULT WINAPI entry(HWND window, UINT keys, UINT *out) {
    const Vertex *vertices;
    const UINT count = game_step(keys, out, &vertices);
    return count ? render(window, vertices, count, NULL) : E_FAIL;
}
#elif defined(WWT_RESIZE)
HRESULT WINAPI entry(HWND window, UINT reserved, UINT *out) {
    return render(window, quads, ARRAYSIZE(quads), out);
}
#elif defined(WWT_INDEXED)
HRESULT WINAPI entry(HWND window) {
    return render(window, quads, ARRAYSIZE(quads), NULL);
}
#else
HRESULT WINAPI entry(HWND window) {
    static const Vertex triangle[] = {
        {{ 0.00f,  0.75f, 0, 1}, {1, 0, 0, 1}},
        {{ 0.75f, -0.75f, 0, 1}, {0, 1, 0, 1}},
        {{-0.75f, -0.75f, 0, 1}, {0, 0, 1, 1}},
    };
    return render(window, triangle, 3, NULL);
}
#endif
