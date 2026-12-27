cbuffer Transform : register(b0) {
    float4 translation;
};

Texture2D checker : register(t0);
SamplerState pointClamp : register(s0);

struct Varying {
    float4 position : SV_Position;
    float2 uv : TEXCOORD0;
};

Varying VS(float4 position : POSITION, float4 color : COLOR0) {
    Varying output;
    output.position = position + translation;
    output.uv = color.xy;
    return output;
}

float4 PS(Varying input) : SV_Target0 {
    return checker.Sample(pointClamp, input.uv);
}
