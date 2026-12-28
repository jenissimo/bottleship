#pragma once

static HRESULT check_swap(IDXGISwapChain *swap, UINT size, UINT *dimensions) {
    DXGI_SWAP_CHAIN_DESC desc;
    const HRESULT hr = IDXGISwapChain_GetDesc(swap, &desc);
    if (FAILED(hr)) return hr;
    if (dimensions) {
        dimensions[0] = desc.BufferDesc.Width;
        dimensions[1] = desc.BufferDesc.Height;
    }
    return desc.BufferDesc.Width == size && desc.BufferDesc.Height == size &&
        desc.BufferDesc.Format == DXGI_FORMAT_R8G8B8A8_UNORM &&
        desc.SampleDesc.Count == 1 && desc.BufferCount == 1 ? S_OK : E_FAIL;
}

static HRESULT check_back(OBJECT(Texture2D) *back, UINT size) {
    DESC(TEXTURE2D_DESC) desc;
#if D3D_VERSION == 110
    ID3D11Texture2D_GetDesc(back, &desc);
#else
    ID3D10Texture2D_GetDesc(back, &desc);
#endif
    return desc.Width == size && desc.Height == size &&
        desc.Format == DXGI_FORMAT_R8G8B8A8_UNORM && desc.SampleDesc.Count == 1 &&
        (desc.BindFlags & DESC(BIND_RENDER_TARGET)) ? S_OK : E_FAIL;
}

#if D3D_VERSION == 110
typedef ID3D11DeviceContext Context;
#ifdef NATIVE_ORACLE
extern void inspect_resize_om(ID3D11DeviceContext *context);
#endif
#else
typedef Device Context;
#endif

static HRESULT try_resize(IDXGISwapChain *swap, Context *context, UINT *out, UINT attempt) {
    // Zero count and UNKNOWN format must preserve the old values on success.
    const HRESULT hr = IDXGISwapChain_ResizeBuffers(swap, 0, 64, 64, DXGI_FORMAT_UNKNOWN, 0);
#if defined(NATIVE_ORACLE) && D3D_VERSION == 110
    if (attempt == 2) inspect_resize_om(context);
#endif
    if (out) out[attempt] = (UINT)hr;
    if (attempt < 2 || (attempt == 2 && D3D_VERSION != 110)) {
        if (hr != DXGI_ERROR_INVALID_CALL) return FAILED(hr) ? hr : E_UNEXPECTED;
        return check_swap(swap, 32, NULL);
    }
    if (hr != S_OK) return FAILED(hr) ? hr : E_UNEXPECTED;
    return check_swap(swap, 64, out ? out + 6 : NULL);
}

static HRESULT probe_resize(IDXGISwapChain *swap, Device *device, Context *context, UINT *out) {
    static const float magenta[] = {1, 0, 1, 1};
    HRESULT hr;
    OBJECT(Texture2D) *back = NULL;
    OBJECT(RenderTargetView) *view = NULL;
    TRY(check_swap(swap, 32, out ? out + 4 : NULL));
    TRY(IDXGISwapChain_GetBuffer(swap, 0, &TEXTURE_IID, (void **)&back));
    TRY(check_back(back, 32));
    TRY(try_resize(swap, context, out, 0));

    TRY(DEVICE(CreateRenderTargetView)(device, (OBJECT(Resource) *)back, NULL, &view));
    RELEASE(back);
    back = NULL;
    CONTEXT(ClearRenderTargetView)(context, view, magenta);
    TRY(try_resize(swap, context, out, 1));

    CONTEXT(OMSetRenderTargets)(context, 1, &view, NULL);
#if D3D_VERSION == 110
    // Only D3D11 retains a reference through the output merger.
    RELEASE(view);
    view = NULL;
#endif
    TRY(try_resize(swap, context, out, 2));
    CONTEXT(OMSetRenderTargets)(context, 0, NULL, NULL);
    RELEASE(view);
    view = NULL;
    TRY(try_resize(swap, context, out, 3));

done:
    RELEASE(view);
    RELEASE(back);
    return hr;
}
