struct Varying {
    float4 position : SV_Position;
    float4 color : COLOR0;
};

Varying VS(float4 position : POSITION, float4 color : COLOR0) {
    Varying output;
    output.position = position;
    output.color = color;
    return output;
}

float4 PS(Varying input) : SV_Target0 {
    return input.color;
}
