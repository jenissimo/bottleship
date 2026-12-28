// The Windows reference captures before discard. Record only after the matching Present succeeds.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <wrl/client.h>
#if D3D_VERSION == 110
#include <d3d11.h>
#else
#include <d3d10_1.h>
#endif
using Microsoft::WRL::ComPtr;

#if defined(WWT_GAME) || defined(WWT_RESIZE)
extern "C" HRESULT WINAPI entry(HWND, UINT, UINT *);
#else
extern "C" HRESULT WINAPI entry(HWND);
#endif

static unsigned char pixels[64 * 64 * 4];
static bool captured;

#if defined(WWT_RESIZE) && D3D_VERSION == 110
extern "C" void inspect_resize_om(ID3D11DeviceContext *context) {
    ComPtr<ID3D11RenderTargetView> view;
    context->OMGetRenderTargets(1, view.GetAddressOf(), nullptr);
    printf("Native D3D11 after third ResizeBuffers, before explicit unbind: RTV %s\n",
        view.Get() ? "still bound" : "unbound");
}
#endif

extern "C" HRESULT capture_frame(IUnknown *back) {
#if D3D_VERSION == 110
    ComPtr<ID3D11Texture2D> source, staging;
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    D3D11_TEXTURE2D_DESC desc;
    D3D11_MAPPED_SUBRESOURCE data;
#else
    ComPtr<ID3D10Texture2D> source, staging;
    ComPtr<ID3D10Device> device;
    D3D10_TEXTURE2D_DESC desc;
    D3D10_MAPPED_TEXTURE2D data;
#endif
    HRESULT hr = back->QueryInterface(IID_PPV_ARGS(&source));
    if (FAILED(hr)) return hr;
    source->GetDevice(&device);
    source->GetDesc(&desc);
    if (desc.Width != 64 || desc.Height != 64 || desc.Format != DXGI_FORMAT_R8G8B8A8_UNORM) return E_FAIL;
    desc.BindFlags = desc.MiscFlags = 0;
#if D3D_VERSION == 110
    desc.Usage = D3D11_USAGE_STAGING;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
#else
    desc.Usage = D3D10_USAGE_STAGING;
    desc.CPUAccessFlags = D3D10_CPU_ACCESS_READ;
#endif
    hr = device->CreateTexture2D(&desc, nullptr, &staging);
    if (FAILED(hr)) return hr;
#if D3D_VERSION == 110
    device->GetImmediateContext(&context);
    context->CopyResource(staging.Get(), source.Get());
    hr = context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &data);
#else
    device->CopyResource(staging.Get(), source.Get());
    hr = staging->Map(0, D3D10_MAP_READ, 0, &data);
#endif
    if (FAILED(hr)) return hr;
    for (unsigned y = 0; y < 64; ++y)
        memcpy(pixels + y * 256, static_cast<unsigned char *>(data.pData) + y * data.RowPitch, 256);
#if D3D_VERSION == 110
    context->Unmap(staging.Get(), 0);
#else
    staging->Unmap(0);
#endif
    captured = true;
    return S_OK;
}

int main(int argc, char **argv) {
    if (argc != 3) return 2;
    HWND window = CreateWindowW(L"STATIC", L"WWT reference", WS_POPUP, 0, 0, 64, 64, nullptr, nullptr, nullptr, nullptr);
    if (!window) return 3;
    FILE *file = nullptr;
    if (fopen_s(&file, argv[1], "wb")) return 4;
    unsigned serial = 0;
    for (const char *input = argv[2]; *input; ++input) {
        if (*input < '0' || *input > '7') return 5;
        UINT record[9] = {unsigned(*input - '0')};
        captured = false;
#if defined(WWT_GAME) || defined(WWT_RESIZE)
        HRESULT hr = entry(window, record[0], record + 1);
#else
        HRESULT hr = entry(window);
#endif
        if (FAILED(hr) || !captured) {
            fprintf(stderr, "Native D3D %d frame %u failed (0x%08lx, captured=%u)\n", D3D_VERSION, serial, hr, captured);
#ifdef WWT_RESIZE
            fprintf(stderr, "ResizeBuffers: %08x %08x %08x %08x, %ux%u -> %ux%u\n",
                record[1], record[2], record[3], record[4], record[5], record[6], record[7], record[8]);
#endif
            return 6;
        }
        if (fwrite(record, sizeof record, 1, file) != 1 || fwrite(pixels, sizeof pixels, 1, file) != 1) return 7;
        ++serial;
    }
    DestroyWindow(window);
    printf("Native D3D %d captured %u frames\n", D3D_VERSION, serial);
    return fclose(file) || !serial;
}
