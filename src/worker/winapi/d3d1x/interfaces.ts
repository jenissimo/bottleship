/**
 * The interfaces of dxgi.h, d3d10.h, d3d10_1.h and d3d11.h (Windows SDK 10.0.26100). i386 programs need
 * the arguments of a method that does nothing too, because it takes them from the stack.
 */
import { extend, UNKNOWN } from "../com";

// dxgi.h
export const IDXGIObject = extend(UNKNOWN, "IDXGIObject", "aec22fb8-76f3-4639-9be0-28eb43a67a2e", {
    SetPrivateData: "pup:u", SetPrivateDataInterface: "pp:u", GetPrivateData: "ppp:u", GetParent: "pp:u",
});
export const IDXGIDeviceSubObject = extend(IDXGIObject, "IDXGIDeviceSubObject", "3d3e0379-f9de-4d58-bb6c-18d62992f1a6", { GetDevice: "pp:u" });
export const IDXGIFactory = extend(IDXGIObject, "IDXGIFactory", "7b7166ec-21c7-44ae-b21a-c9ae321ae369", {
    EnumAdapters: "up:u", MakeWindowAssociation: "hu:u", GetWindowAssociation: "p:u", CreateSwapChain: "ppp:u", CreateSoftwareAdapter: "pp:u",
});
export const IDXGIFactory1 = extend(IDXGIFactory, "IDXGIFactory1", "770aae78-f26f-4dba-a829-253c83d1b387", { EnumAdapters1: "up:u", IsCurrent: ":u" });
export const IDXGIAdapter = extend(IDXGIObject, "IDXGIAdapter", "2411e7e1-12ac-4ccf-bd14-9798e8534dc0", {
    EnumOutputs: "up:u", GetDesc: "p:u", CheckInterfaceSupport: "pp:u",
});
export const IDXGIAdapter1 = extend(IDXGIAdapter, "IDXGIAdapter1", "29038f61-3839-4626-91fd-086879011a05", { GetDesc1: "p:u" });
export const IDXGIOutput = extend(IDXGIObject, "IDXGIOutput", "ae02eedb-c735-4690-8d52-5a8dc20213aa", {
    GetDesc: "p:u", GetDisplayModeList: "uupp:u", FindClosestMatchingMode: "ppp:u", WaitForVBlank: ":u", TakeOwnership: "pu:u", ReleaseOwnership: ":v",
    GetGammaControlCapabilities: "p:u", SetGammaControl: "p:u", GetGammaControl: "p:u", SetDisplaySurface: "p:u", GetDisplaySurfaceData: "p:u",
    GetFrameStatistics: "p:u",
});
export const IDXGIDevice = extend(IDXGIObject, "IDXGIDevice", "54ec77fa-1377-44e6-8c32-88fd5f44c84c", {
    GetAdapter: "p:u", CreateSurface: "puupp:u", QueryResourceResidency: "ppu:u", SetGPUThreadPriority: "i:u", GetGPUThreadPriority: "p:u",
});
export const IDXGIDevice1 = extend(IDXGIDevice, "IDXGIDevice1", "77db970f-6276-48ba-ba28-070143b4392c", { SetMaximumFrameLatency: "u:u", GetMaximumFrameLatency: "p:u" });
export const IDXGISwapChain = extend(IDXGIDeviceSubObject, "IDXGISwapChain", "310d36a0-d2e7-4c0a-aa04-6a9d23b8886a", {
    Present: "uu:u", GetBuffer: "upp:u", SetFullscreenState: "up:u", GetFullscreenState: "pp:u", GetDesc: "p:u", ResizeBuffers: "uuuuu:u",
    ResizeTarget: "p:u", GetContainingOutput: "p:u", GetFrameStatistics: "p:u", GetLastPresentCount: "p:u",
});

// d3d10.h
export const ID3D10DeviceChild = extend(UNKNOWN, "ID3D10DeviceChild", "9b7e4c00-342c-4106-a19f-4f2704f689f0", {
    GetDevice: "p:v", GetPrivateData: "ppp:u", SetPrivateData: "pup:u", SetPrivateDataInterface: "pp:u",
});
export const ID3D10Resource = extend(ID3D10DeviceChild, "ID3D10Resource", "9b7e4c01-342c-4106-a19f-4f2704f689f0", {
    GetType: "p:v", SetEvictionPriority: "u:v", GetEvictionPriority: ":u",
});
export const ID3D10Buffer = extend(ID3D10Resource, "ID3D10Buffer", "9b7e4c02-342c-4106-a19f-4f2704f689f0", { Map: "uup:u", Unmap: ":v", GetDesc: "p:v" });
export const ID3D10Texture2D = extend(ID3D10Resource, "ID3D10Texture2D", "9b7e4c04-342c-4106-a19f-4f2704f689f0", { Map: "uuup:u", Unmap: "u:v", GetDesc: "p:v" });
export const ID3D10View = extend(ID3D10DeviceChild, "ID3D10View", "c902b03f-60a7-49ba-9936-2a3ab37a7e33", { GetResource: "p:v" });
export const ID3D10RenderTargetView = extend(ID3D10View, "ID3D10RenderTargetView", "9b7e4c08-342c-4106-a19f-4f2704f689f0", { GetDesc: "p:v" });
export const ID3D10DepthStencilView = extend(ID3D10View, "ID3D10DepthStencilView", "9b7e4c09-342c-4106-a19f-4f2704f689f0", { GetDesc: "p:v" });
export const ID3D10ShaderResourceView = extend(ID3D10View, "ID3D10ShaderResourceView", "9b7e4c07-342c-4106-a19f-4f2704f689f0", { GetDesc: "p:v" });
export const ID3D10SamplerState = extend(ID3D10DeviceChild, "ID3D10SamplerState", "9b7e4c0c-342c-4106-a19f-4f2704f689f0", { GetDesc: "p:v" });
export const ID3D10VertexShader = extend(ID3D10DeviceChild, "ID3D10VertexShader", "9b7e4c0a-342c-4106-a19f-4f2704f689f0", {});
export const ID3D10PixelShader = extend(ID3D10DeviceChild, "ID3D10PixelShader", "4968b601-9d00-4cde-8346-8e7f675819b6", {});
export const ID3D10InputLayout = extend(ID3D10DeviceChild, "ID3D10InputLayout", "9b7e4c0b-342c-4106-a19f-4f2704f689f0", {});
export const ID3D10BlendState = extend(ID3D10DeviceChild, "ID3D10BlendState", "edad8d19-8a35-4d6d-8566-2ea276cde161", { GetDesc: "p:v" });
export const ID3D10DepthStencilState = extend(ID3D10DeviceChild, "ID3D10DepthStencilState", "2b4b1cc8-a4ad-41f8-8322-ca86fc3ec675", { GetDesc: "p:v" });
export const ID3D10RasterizerState = extend(ID3D10DeviceChild, "ID3D10RasterizerState", "a2a07292-89af-4345-be2e-c53d9fbb6e9f", { GetDesc: "p:v" });
export const ID3D10Device = extend(UNKNOWN, "ID3D10Device", "9b7e4c0f-342c-4106-a19f-4f2704f689f0", {
    VSSetConstantBuffers: "uup:v", PSSetShaderResources: "uup:v", PSSetShader: "p:v", PSSetSamplers: "uup:v", VSSetShader: "p:v",
    DrawIndexed: "uui:v", Draw: "uu:v", PSSetConstantBuffers: "uup:v", IASetInputLayout: "p:v", IASetVertexBuffers: "uuppp:v",
    IASetIndexBuffer: "puu:v", DrawIndexedInstanced: "uuuiu:v", DrawInstanced: "uuuu:v", GSSetConstantBuffers: "uup:v", GSSetShader: "p:v",
    IASetPrimitiveTopology: "u:v", VSSetShaderResources: "uup:v", VSSetSamplers: "uup:v", SetPredication: "pu:v", GSSetShaderResources: "uup:v",
    GSSetSamplers: "uup:v", OMSetRenderTargets: "upp:v", OMSetBlendState: "ppu:v", OMSetDepthStencilState: "pu:v", SOSetTargets: "upp:v",
    DrawAuto: ":v", RSSetState: "p:v", RSSetViewports: "up:v", RSSetScissorRects: "up:v", CopySubresourceRegion: "puuuupup:v", CopyResource: "pp:v",
    UpdateSubresource: "puppuu:v", ClearRenderTargetView: "pp:v", ClearDepthStencilView: "pufu:v", GenerateMips: "p:v", ResolveSubresource: "pupuu:v",
    VSGetConstantBuffers: "uup:v", PSGetShaderResources: "uup:v", PSGetShader: "p:v", PSGetSamplers: "uup:v", VSGetShader: "p:v",
    PSGetConstantBuffers: "uup:v", IAGetInputLayout: "p:v", IAGetVertexBuffers: "uuppp:v", IAGetIndexBuffer: "ppp:v", GSGetConstantBuffers: "uup:v",
    GSGetShader: "p:v", IAGetPrimitiveTopology: "p:v", VSGetShaderResources: "uup:v", VSGetSamplers: "uup:v", GetPredication: "pp:v",
    GSGetShaderResources: "uup:v", GSGetSamplers: "uup:v", OMGetRenderTargets: "upp:v", OMGetBlendState: "ppp:v", OMGetDepthStencilState: "pp:v",
    SOGetTargets: "upp:v", RSGetState: "p:v", RSGetViewports: "pp:v", RSGetScissorRects: "pp:v", GetDeviceRemovedReason: ":u",
    SetExceptionMode: "u:u", GetExceptionMode: ":u", GetPrivateData: "ppp:u", SetPrivateData: "pup:u", SetPrivateDataInterface: "pp:u",
    ClearState: ":v", Flush: ":v", CreateBuffer: "ppp:u", CreateTexture1D: "ppp:u", CreateTexture2D: "ppp:u", CreateTexture3D: "ppp:u",
    CreateShaderResourceView: "ppp:u", CreateRenderTargetView: "ppp:u", CreateDepthStencilView: "ppp:u", CreateInputLayout: "puppp:u",
    CreateVertexShader: "ppp:u", CreateGeometryShader: "ppp:u", CreateGeometryShaderWithStreamOutput: "pppuup:u", CreatePixelShader: "ppp:u",
    CreateBlendState: "pp:u", CreateDepthStencilState: "pp:u", CreateRasterizerState: "pp:u", CreateSamplerState: "pp:u", CreateQuery: "pp:u",
    CreatePredicate: "pp:u", CreateCounter: "pp:u", CheckFormatSupport: "up:u", CheckMultisampleQualityLevels: "uup:u", CheckCounterInfo: "p:v",
    CheckCounter: "ppppppppp:u", GetCreationFlags: ":u", OpenSharedResource: "hpp:u", SetTextFilterSize: "uu:v", GetTextFilterSize: "pp:v",
});

// d3d10_1.h
export const ID3D10ShaderResourceView1 = extend(ID3D10ShaderResourceView, "ID3D10ShaderResourceView1", "9b7e4c87-342c-4106-a19f-4f2704f689f0", { GetDesc1: "p:v" });
export const ID3D10Device1 = extend(ID3D10Device, "ID3D10Device1", "9b7e4c8f-342c-4106-a19f-4f2704f689f0", {
    CreateShaderResourceView1: "ppp:u", CreateBlendState1: "pp:u", GetFeatureLevel: ":u",
});

// d3d11.h
export const ID3D11DeviceChild = extend(UNKNOWN, "ID3D11DeviceChild", "1841e5c8-16b0-489b-bcc8-44cfb0d5deae", {
    GetDevice: "p:v", GetPrivateData: "ppp:u", SetPrivateData: "pup:u", SetPrivateDataInterface: "pp:u",
});
export const ID3D11Resource = extend(ID3D11DeviceChild, "ID3D11Resource", "dc8e63f3-d12b-4952-b47b-5e45026a862d", {
    GetType: "p:v", SetEvictionPriority: "u:v", GetEvictionPriority: ":u",
});
export const ID3D11Buffer = extend(ID3D11Resource, "ID3D11Buffer", "48570b85-d1ee-4fcd-a250-eb350722b037", { GetDesc: "p:v" });
export const ID3D11Texture2D = extend(ID3D11Resource, "ID3D11Texture2D", "6f15aaf2-d208-4e89-9ab4-489535d34f9c", { GetDesc: "p:v" });
export const ID3D11View = extend(ID3D11DeviceChild, "ID3D11View", "839d1216-bb2e-412b-b7f4-a9dbebe08ed1", { GetResource: "p:v" });
export const ID3D11RenderTargetView = extend(ID3D11View, "ID3D11RenderTargetView", "dfdba067-0b8d-4865-875b-d7b4516cc164", { GetDesc: "p:v" });
export const ID3D11DepthStencilView = extend(ID3D11View, "ID3D11DepthStencilView", "9fdac92a-1876-48c3-afad-25b94f84a9b6", { GetDesc: "p:v" });
export const ID3D11ShaderResourceView = extend(ID3D11View, "ID3D11ShaderResourceView", "b0e06fe0-8192-4e1a-b1ca-36d7414710b2", { GetDesc: "p:v" });
export const ID3D11SamplerState = extend(ID3D11DeviceChild, "ID3D11SamplerState", "da6fea51-564c-4487-9810-f0d0f9b4e3a5", { GetDesc: "p:v" });
export const ID3D11VertexShader = extend(ID3D11DeviceChild, "ID3D11VertexShader", "3b301d64-d678-4289-8897-22f8928b72f3", {});
export const ID3D11PixelShader = extend(ID3D11DeviceChild, "ID3D11PixelShader", "ea82e40d-51dc-4f33-93d4-db7c9125ae8c", {});
export const ID3D11InputLayout = extend(ID3D11DeviceChild, "ID3D11InputLayout", "e4819ddc-4cf0-4025-bd26-5de82a3e07b7", {});
export const ID3D11BlendState = extend(ID3D11DeviceChild, "ID3D11BlendState", "75b68faa-347d-4159-8f45-a0640f01cd9a", { GetDesc: "p:v" });
export const ID3D11DepthStencilState = extend(ID3D11DeviceChild, "ID3D11DepthStencilState", "03823efb-8d8f-4e1c-9aa2-f64bb2cbfdf1", { GetDesc: "p:v" });
export const ID3D11RasterizerState = extend(ID3D11DeviceChild, "ID3D11RasterizerState", "9bb4ab81-ab1a-4d8f-b506-fc04200b6ee7", { GetDesc: "p:v" });
export const ID3D11Device = extend(UNKNOWN, "ID3D11Device", "db6f6ddb-ac77-4e88-8253-819df9bbf140", {
    CreateBuffer: "ppp:u", CreateTexture1D: "ppp:u", CreateTexture2D: "ppp:u", CreateTexture3D: "ppp:u", CreateShaderResourceView: "ppp:u",
    CreateUnorderedAccessView: "ppp:u", CreateRenderTargetView: "ppp:u", CreateDepthStencilView: "ppp:u", CreateInputLayout: "puppp:u",
    CreateVertexShader: "pppp:u", CreateGeometryShader: "pppp:u", CreateGeometryShaderWithStreamOutput: "pppupuupp:u", CreatePixelShader: "pppp:u",
    CreateHullShader: "pppp:u", CreateDomainShader: "pppp:u", CreateComputeShader: "pppp:u", CreateClassLinkage: "p:u", CreateBlendState: "pp:u",
    CreateDepthStencilState: "pp:u", CreateRasterizerState: "pp:u", CreateSamplerState: "pp:u", CreateQuery: "pp:u", CreatePredicate: "pp:u",
    CreateCounter: "pp:u", CreateDeferredContext: "up:u", OpenSharedResource: "hpp:u", CheckFormatSupport: "up:u",
    CheckMultisampleQualityLevels: "uup:u", CheckCounterInfo: "p:v", CheckCounter: "ppppppppp:u", CheckFeatureSupport: "upu:u",
    GetPrivateData: "ppp:u", SetPrivateData: "pup:u", SetPrivateDataInterface: "pp:u", GetFeatureLevel: ":u", GetCreationFlags: ":u",
    GetDeviceRemovedReason: ":u", GetImmediateContext: "p:v", SetExceptionMode: "u:u", GetExceptionMode: ":u",
});
export const ID3D11DeviceContext = extend(ID3D11DeviceChild, "ID3D11DeviceContext", "c0bfa96c-e089-44fb-8eaf-26f8796190da", {
    VSSetConstantBuffers: "uup:v", PSSetShaderResources: "uup:v", PSSetShader: "ppu:v", PSSetSamplers: "uup:v", VSSetShader: "ppu:v",
    DrawIndexed: "uui:v", Draw: "uu:v", Map: "puuup:u", Unmap: "pu:v", PSSetConstantBuffers: "uup:v", IASetInputLayout: "p:v",
    IASetVertexBuffers: "uuppp:v", IASetIndexBuffer: "puu:v", DrawIndexedInstanced: "uuuiu:v", DrawInstanced: "uuuu:v", GSSetConstantBuffers: "uup:v",
    GSSetShader: "ppu:v", IASetPrimitiveTopology: "u:v", VSSetShaderResources: "uup:v", VSSetSamplers: "uup:v", Begin: "p:v", End: "p:v",
    GetData: "ppuu:u", SetPredication: "pu:v", GSSetShaderResources: "uup:v", GSSetSamplers: "uup:v", OMSetRenderTargets: "upp:v",
    OMSetRenderTargetsAndUnorderedAccessViews: "uppuupp:v", OMSetBlendState: "ppu:v", OMSetDepthStencilState: "pu:v", SOSetTargets: "upp:v",
    DrawAuto: ":v", DrawIndexedInstancedIndirect: "pu:v", DrawInstancedIndirect: "pu:v", Dispatch: "uuu:v", DispatchIndirect: "pu:v",
    RSSetState: "p:v", RSSetViewports: "up:v", RSSetScissorRects: "up:v", CopySubresourceRegion: "puuuupup:v", CopyResource: "pp:v",
    UpdateSubresource: "puppuu:v", CopyStructureCount: "pup:v", ClearRenderTargetView: "pp:v", ClearUnorderedAccessViewUint: "pp:v",
    ClearUnorderedAccessViewFloat: "pp:v", ClearDepthStencilView: "pufu:v", GenerateMips: "p:v", SetResourceMinLOD: "pf:v", GetResourceMinLOD: "p:u",
    ResolveSubresource: "pupuu:v", ExecuteCommandList: "pu:v", HSSetShaderResources: "uup:v", HSSetShader: "ppu:v", HSSetSamplers: "uup:v",
    HSSetConstantBuffers: "uup:v", DSSetShaderResources: "uup:v", DSSetShader: "ppu:v", DSSetSamplers: "uup:v", DSSetConstantBuffers: "uup:v",
    CSSetShaderResources: "uup:v", CSSetUnorderedAccessViews: "uupp:v", CSSetShader: "ppu:v", CSSetSamplers: "uup:v", CSSetConstantBuffers: "uup:v",
    VSGetConstantBuffers: "uup:v", PSGetShaderResources: "uup:v", PSGetShader: "ppp:v", PSGetSamplers: "uup:v", VSGetShader: "ppp:v",
    PSGetConstantBuffers: "uup:v", IAGetInputLayout: "p:v", IAGetVertexBuffers: "uuppp:v", IAGetIndexBuffer: "ppp:v", GSGetConstantBuffers: "uup:v",
    GSGetShader: "ppp:v", IAGetPrimitiveTopology: "p:v", VSGetShaderResources: "uup:v", VSGetSamplers: "uup:v", GetPredication: "pp:v",
    GSGetShaderResources: "uup:v", GSGetSamplers: "uup:v", OMGetRenderTargets: "upp:v", OMGetRenderTargetsAndUnorderedAccessViews: "uppuup:v",
    OMGetBlendState: "ppp:v", OMGetDepthStencilState: "pp:v", SOGetTargets: "up:v", RSGetState: "p:v", RSGetViewports: "pp:v",
    RSGetScissorRects: "pp:v", HSGetShaderResources: "uup:v", HSGetShader: "ppp:v", HSGetSamplers: "uup:v", HSGetConstantBuffers: "uup:v",
    DSGetShaderResources: "uup:v", DSGetShader: "ppp:v", DSGetSamplers: "uup:v", DSGetConstantBuffers: "uup:v", CSGetShaderResources: "uup:v",
    CSGetUnorderedAccessViews: "uup:v", CSGetShader: "ppp:v", CSGetSamplers: "uup:v", CSGetConstantBuffers: "uup:v", ClearState: ":v", Flush: ":v",
    GetType: ":u", GetContextFlags: ":u", FinishCommandList: "up:u",
});
