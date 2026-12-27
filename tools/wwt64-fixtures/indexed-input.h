#pragma once

// The near square covers [8,40)^2 after translation. Reversing U on the far
// square makes the entire overlap change color if depth testing is lost.
static const Vertex quads[] = {
    {{-0.875f,  0.875f, 0.25f, 1}, {0, 0, 0, 1}},
    {{ 0.125f,  0.875f, 0.25f, 1}, {1, 0, 0, 1}},
    {{-0.875f, -0.125f, 0.25f, 1}, {0, 1, 0, 1}},
    {{ 0.125f, -0.125f, 0.25f, 1}, {1, 1, 0, 1}},
    {{-0.375f,  0.375f, 0.75f, 1}, {1, 0, 0, 1}},
    {{ 0.625f,  0.375f, 0.75f, 1}, {0, 0, 0, 1}},
    {{-0.375f, -0.625f, 0.75f, 1}, {1, 1, 0, 1}},
    {{ 0.625f, -0.625f, 0.75f, 1}, {0, 1, 0, 1}},
};

// The byte offset and StartIndexLocation each skip one element. The
// remaining one-based indices require BaseVertexLocation = -1.
static const UINT16 indices[] = {8, 7, 1, 2, 3, 3, 2, 4, 5, 6, 7, 7, 6, 8};
static const float translation[] = {0.125f, -0.125f, 0, 0};
static const UINT32 checker[] = {
    0xffcce635, 0xff4c78ff, 0xffcce635, 0xff4c78ff,
    0xff4c78ff, 0xffcce635, 0xff4c78ff, 0xffcce635,
    0xffcce635, 0xff4c78ff, 0xffcce635, 0xff4c78ff,
    0xff4c78ff, 0xffcce635, 0xff4c78ff, 0xffcce635,
};
static const DESC(BUFFER_DESC) index_desc = {
    .ByteWidth = sizeof(indices), .Usage = DESC(USAGE_IMMUTABLE), .BindFlags = DESC(BIND_INDEX_BUFFER),
};
static const DESC(BUFFER_DESC) constant_desc = {
    .ByteWidth = sizeof(translation), .Usage = DESC(USAGE_IMMUTABLE), .BindFlags = DESC(BIND_CONSTANT_BUFFER),
};
static const DESC(TEXTURE2D_DESC) checker_desc = {
    .Width = 4, .Height = 4, .MipLevels = 1, .ArraySize = 1,
    .Format = DXGI_FORMAT_R8G8B8A8_UNORM, .SampleDesc = {1, 0},
    .Usage = DESC(USAGE_IMMUTABLE), .BindFlags = DESC(BIND_SHADER_RESOURCE),
};
static const DESC(TEXTURE2D_DESC) depth_desc = {
    .Width = 64, .Height = 64, .MipLevels = 1, .ArraySize = 1,
    .Format = DXGI_FORMAT_D32_FLOAT, .SampleDesc = {1, 0},
    .Usage = DESC(USAGE_DEFAULT), .BindFlags = DESC(BIND_DEPTH_STENCIL),
};
static const DESC(SAMPLER_DESC) sampler_desc = {
    .Filter = DESC(FILTER_MIN_MAG_MIP_POINT),
    .AddressU = DESC(TEXTURE_ADDRESS_CLAMP),
    .AddressV = DESC(TEXTURE_ADDRESS_CLAMP),
    .AddressW = DESC(TEXTURE_ADDRESS_CLAMP),
    .MaxAnisotropy = 1, .ComparisonFunc = DESC(COMPARISON_NEVER),
    .MinLOD = 0, .MaxLOD = 0,
};
static const DESC(SUBRESOURCE_DATA) index_data = {.pSysMem = indices};
static const DESC(SUBRESOURCE_DATA) constant_data = {.pSysMem = translation};
static const DESC(SUBRESOURCE_DATA) checker_data = {.pSysMem = checker, .SysMemPitch = 16};
