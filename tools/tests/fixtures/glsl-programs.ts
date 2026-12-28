/** Small programs of our own, each around one group of GLSL features. */

export interface GlslProgram { readonly name: string; readonly vertex: string; readonly fragment: string }

const FULLSCREEN_150 = `#version 150
in vec4 position;
in vec2 uv;
out vec2 v_uv;
void main() { v_uv = uv; gl_Position = position; }
`;

export const GLSL_PROGRAMS: readonly GlslProgram[] = [
    {
        name: "legacy names of 1.10",
        vertex: `
            uniform vec4 tint;
            varying vec3 normal;
            void main() {
                gl_Position = ftransform();
                normal = gl_NormalMatrix * gl_Normal;
                gl_FrontColor = gl_Color * tint;
                gl_BackColor = vec4(1) - gl_Color;
                gl_TexCoord[0] = gl_TextureMatrix[0] * gl_MultiTexCoord0;
                gl_TexCoord[1].st = gl_MultiTexCoord1.st;
                gl_FogFragCoord = length((gl_ModelViewMatrix * gl_Vertex).xyz);
            }`,
        fragment: `
            uniform sampler2D diffuse;
            uniform sampler2D lightmap;
            varying vec3 normal;
            void main() {
                vec4 base = texture2D(diffuse, gl_TexCoord[0].xy) * texture2D(lightmap, gl_TexCoord[1].st, -0.5);
                float light = max(dot(normalize(normal), gl_LightSource[0].position.xyz), 0.0);
                float fog = clamp((gl_Fog.end - gl_FogFragCoord) * gl_Fog.scale, 0.0, 1.0);
                gl_FragColor = mix(gl_Fog.color, base * gl_Color * light, fog);
            }`,
    },
    {
        name: "legacy names redeclared in 1.50",
        vertex: `#version 150
            uniform vec4 rows[4];
            in vec4 in_Position;
            in vec4 in_Color;
            out vec4 gl_Position;
            out vec4 gl_FrontColor;
            void main() {
                gl_Position.x = dot(in_Position, rows[0 /* row */]);
                gl_Position.y = dot(in_Position, rows[1]);
                gl_Position.zw = vec2(dot(in_Position, rows[2]), dot(in_Position, rows[3]));
                gl_FrontColor = in_Color.bgra;
            }`,
        fragment: `#version 150
            in vec4 gl_FragCoord;
            in vec4 gl_Color;
            out vec4 gl_FragColor;
            out float gl_FragDepth;
            void main() {
                gl_FragColor = gl_Color * fract(gl_FragCoord.x * 0.5);
                gl_FragDepth = gl_FragCoord.z;
            }`,
    },
    {
        name: "overloads and sampler parameters",
        vertex: FULLSCREEN_150,
        fragment: `#version 150
            uniform sampler2D first;
            uniform sampler2D second;
            uniform sampler2DShadow shadow;
            uniform samplerCube cube;
            uniform samplerCubeShadow cubeShadow;
            in vec2 v_uv;
            out vec4 color;
            void clip(float v) { if (v < 0.0) { discard; } }
            void clip(vec4 v) { if (any(lessThan(v, vec4(0.0)))) { discard; } }
            vec4 read(sampler2D sampler, vec2 at) { return texture(sampler, at); }
            vec4 read(sampler2D samp, vec2 at, vec2 dx, vec2 dy) { return textureGrad(samp, at, dx, dy); }
            vec4 read(sampler2DShadow samp, vec3 at) { return vec4(texture(samp, at)); }
            vec4 readProj(sampler2D samp, vec3 at) { return textureProj(samp, at); }
            vec4 both(sampler2D a, sampler2D b, vec2 at) { return read(a, at) + read(b, at); }
            void main() {
                color = both(first, second, v_uv) + both(second, first, v_uv);
                color += read(first, v_uv, dFdx(v_uv), dFdy(v_uv)) + readProj(second, vec3(v_uv, 2));
                color += read(shadow, vec3(v_uv, 0.5)) + texture(cube, vec3(v_uv, 1.0), 1.0);
                color *= texture(cubeShadow, vec4(v_uv, 1.0, 0.5));
                clip(color);
                clip(color.a - 0.1);
            }`,
    },
    {
        name: "side effects inside expressions",
        vertex: FULLSCREEN_150,
        fragment: `#version 150
            in vec2 v_uv;
            out vec4 color;
            int counter = 3;
            int next() { return counter++; }
            void split(in vec4 v, out vec2 a, inout vec2 b) { a = v.xy; b += v.zw; }
            float store(out float x, float y) { x = y; return x * 2.0; }
            void main() {
                float list[4];
                int i = 0;
                list[i++] = v_uv.x;
                list[i++] = list[0] + float(i);
                list[i] = list[i - 1] = 4.0;
                list[3] = float(next() + next() * counter);
                float a, b;
                a = b = v_uv.y;
                a += (b *= 2.0) + b--;
                bool done = v_uv.x > 0.5 && (a = 3.0) > b || --i > 1;
                vec4 v = vec4(list[0], list[1], list[2], list[3]);
                split(v.wzyx, v.zx, v.yw);
                float t = done ? (a++, a) : store(v.x, b);
                color = v + vec4(a, b, t, store(list[2], 1.0) + list[2]);
            }`,
    },
    {
        name: "control flow",
        vertex: FULLSCREEN_150,
        fragment: `#version 150
            uniform int count;
            uniform sampler2D image;
            in vec2 v_uv;
            out vec4 color;
            float pick(int which) {
                switch (which) {
                    case 0: return 1.0;
                    case 1:
                    case 2: { float x = 2.0; if (count > 3) break; return x; }
                    case 3: color.g += 0.5;
                    default: return 3.0;
                }
                return 4.0;
            }
            float early(float x) {
                if (x > 0.5) return 1.0; else return 2.0;
            }
            float falls(float x) { while (x < 10.0) { x *= 2.0; if (x > 5.0) return x; } }
            void main() {
                color = vec4(0);
                for (int i = 0; i < count; i++) {
                    if (i == 2) continue;
                    if (i > 6) break;
                    color += texture(image, v_uv * float(i));
                }
                for (int i = 0, j = 4; i < j; ++i, --j) { int i = 3; color.r += float(i * j); }
                int n = 0;
                do { n++; if (n == 3) continue; color.b += 0.1; } while (n < 5);
                while (bool more = n > 0) { n--; }
                color.a = pick(n) + early(v_uv.x) + falls(v_uv.y);
            }`,
    },
    {
        name: "matrices",
        vertex: `#version 150
            uniform mat4 mvp;
            uniform mat3x4 bone;
            uniform mat2 small;
            uniform mat4x3 wide;
            uniform mat2 list[3];
            in vec4 position;
            in mat3 basis;
            out mat3 v_basis;
            void main() {
                vec3 skinned = position * bone;
                gl_Position = mvp * vec4(skinned, 1.0);
                gl_Position.xy = small * gl_Position.xy;
                gl_Position.xyz += wide * position;
                gl_Position.xy *= list[1];
                gl_Position.zw += list[gl_VertexID][1];
                v_basis = basis;
            }`,
        fragment: `#version 150
            uniform mat4 m;
            in mat3 v_basis;
            out vec4 color;
            void main() {
                mat4 a = mat4(2.0), b = mat4(v_basis), c = inverse(m);
                mat3 d = mat3(a) * transpose(v_basis), e = inverse(v_basis);
                mat2 f = mat2(1, 2, 3, 4), g = mat2(d), h = inverse(f);
                mat2x3 p = mat2x3(vec3(1), vec3(2));
                mat4x2 q = outerProduct(vec2(1, 2), vec4(3));
                a += b; a = a / 2.0 + 1.0; a -= -c; b = matrixCompMult(a, b); b++;
                a[1] = vec4(1); a[2][3] = 5.0; a[3].xy *= 2.0;
                float same = float(a == b) + float(f != g);
                color = a * vec4(p * vec2(1), 1) + (b * c)[2] + vec4(d * e[0], determinant(m)) + vec4(h * (q * vec4(1)), same, 0);
            }`,
    },
    {
        name: "structs, arrays and constants",
        vertex: FULLSCREEN_150,
        fragment: `#version 150
            struct Light { vec4 position; vec3 color; float range; bool on; };
            struct Pair { Light first; float weights[3]; };
            uniform Light lights[2];
            uniform Pair pair;
            uniform float table[5];
            uniform vec2 offsets[3];
            uniform bool flags[2];
            uniform bvec3 mask;
            const float KERNEL[3] = float[3](0.25, 0.5, 0.25);
            const int N = KERNEL.length() - 1;
            const vec2 HALF = vec2(1.0, 2.0) * 0.5;
            in vec2 v_uv;
            out vec4 color;
            vec3 shade(Light light) { return light.on ? light.color * light.range : vec3(0); }
            float sum(float values[5]) { float s = 0.0; for (int i = 0; i < values.length(); i++) s += values[i]; return s; }
            void main() {
                Light local = lights[1];
                local.color.rg = HALF;
                Pair copy = pair;
                float mine[2] = float[](1.0, 2.0);
                vec3 total = shade(lights[0]) + shade(local) + shade(copy.first);
                for (int i = 0; i <= N; i++) total += KERNEL[i] * copy.weights[i] * offsets[i].y;
                if (flags[1] && all(mask) || local == lights[0]) total.x += mine[1];
                color = vec4(total, sum(table));
            }`,
    },
    {
        name: "uniform blocks",
        vertex: `#version 150
            layout(std140, row_major) uniform;
            layout(std140) uniform Bones { vec4 matrices[408]; };
            layout(std140) uniform View { mat4 projection; layout(column_major) mat4 view; mat2x3 odd; mat2 tiny; float time; bool on; } camera;
            in vec4 position;
            in vec4 indices;
            void main() {
                int joint = int(indices.x * 255.1 * 3);
                vec4 p = vec4(dot(matrices[joint + 0], position), dot(matrices[joint + 1], position), dot(matrices[joint + 2], position), 1.0);
                gl_Position = camera.projection * camera.view * p;
                gl_Position.x += camera.projection[1][2] + camera.projection[joint].y + camera.odd[1].z;
                gl_Position.xy += camera.on ? camera.tiny * vec2(camera.time) : vec2(0);
            }`,
        fragment: `#version 150
            layout(std140) uniform Material { vec4 diffuse; float shininess; vec3 specular; } materials[2];
            out vec4 color;
            void main() { color = materials[0].diffuse * materials[1].shininess + vec4(materials[1].specular, 1); }`,
    },
    {
        name: "texture functions",
        vertex: `#version 150
            uniform sampler2D heights;
            in vec4 position;
            out vec4 v_uv;
            void main() {
                v_uv = position;
                gl_Position = position + texture(heights, position.xy) + textureLod(heights, position.xy, 1.0)
                    + texelFetch(heights, ivec2(position.xy), 0) + vec4(textureSize(heights, 0), 0, 0);
            }`,
        fragment: `#version 150
            #extension GL_ARB_shader_texture_lod : enable
            uniform sampler1D line;
            uniform sampler2D image;
            uniform sampler3D volume;
            uniform samplerCube cube;
            uniform sampler2DArray layers;
            uniform sampler2DRect rect;
            uniform sampler2DArrayShadow layerShadow;
            uniform sampler2DShadow shadow;
            uniform usampler2D bits;
            uniform sampler2D stack[3];
            uniform int which;
            in vec4 v_uv;
            out vec4 color;
            void main() {
                color = texture(line, v_uv.x) + textureProj(line, v_uv) + texture1D(line, v_uv.x, 0.5);
                color += textureOffset(image, v_uv.xy, ivec2(1, -2)) + textureProjLod(image, v_uv.xyz, 1.0);
                color += textureProjGrad(image, v_uv, v_uv.xy, v_uv.zw) + texture2DLod(image, v_uv.xy, 0.0);
                color += textureProjOffset(image, v_uv, ivec2(1), 0.5) + texture2DProj(image, v_uv);
                color += texture(volume, v_uv.xyz) + textureLodOffset(volume, v_uv.xyz, 1.0, ivec3(1));
                color += textureLod(cube, v_uv.xyz, 2.0) + textureGrad(cube, v_uv.xyz, dFdx(v_uv.xyz), dFdy(v_uv.xyz));
                color += texture(layers, v_uv.xyz) + texelFetch(layers, ivec3(1, 2, 0), 1);
                color += texture(rect, v_uv.xy) + texelFetch(rect, ivec2(3)) + texture2DRect(rect, v_uv.xy);
                color += shadow2D(shadow, v_uv.xyz) + textureProj(shadow, v_uv) + textureLod(shadow, v_uv.xyz, 0.0);
                color += texture(layerShadow, v_uv) + vec4(texelFetch(bits, ivec2(0), 0));
                color += texture(stack[0], v_uv.xy) + texture(stack[which], v_uv.xy) + vec4(textureSize(layers, 0), 1);
            }`,
    },
    {
        name: "integers and bit operations",
        vertex: `#version 150
            in ivec2 cell;
            in uint id;
            flat out ivec2 v_cell;
            flat out uint v_id;
            noperspective centroid out float v_depth;
            void main() { v_cell = cell; v_id = id; v_depth = 1.0; gl_Position = vec4(cell, gl_InstanceID, 1); }`,
        fragment: `#version 150
            flat in ivec2 v_cell;
            flat in uint v_id;
            noperspective centroid in float v_depth;
            out vec4 color;
            void main() {
                ivec2 a = v_cell % 4 ^ 3;
                uint b = (v_id >> 3) & 0xffu | 1u << 2;
                a <<= 1; a |= ivec2(1, 2); a = ~a & 7; b %= 5u;
                bvec2 same = equal(a, v_cell);
                color = vec4(a, b, v_depth) * float(b / 3u) + vec4(not(same), 0, 1);
                color.x += float(int(b) * -2147483648) + float(true ^^ same.x);
            }`,
    },
    {
        name: "built-in functions",
        vertex: FULLSCREEN_150,
        fragment: `#version 150
            in vec2 v_uv;
            out vec4 color;
            void main() {
                vec4 v = vec4(v_uv, v_uv * 2);
                float whole, x = v_uv.x;
                color = mod(v, 0.3) + mod(v, v.wzyx) + vec4(modf(x, whole), whole, smoothstep(1.0, 0.0, x), 0);
                color += min(v, 0.5) + max(v, x) + clamp(v, 0.1, 0.9) + clamp(v, 0.9, 0.1) + step(0.5, v) + smoothstep(0.2, 0.4, v);
                color += mix(v, v.yxwz, 0.5) + mix(v, v.yxwz, v) + mix(v, v.yxwz, lessThan(v, vec4(0.5)));
                color.xyz += cross(v.xyz, v.yzw) + reflect(v.xyz, v.zyx) + refract(v.xyz, v.zyx, 0.9) + faceforward(v.xyz, v.xyz, v.zyx);
                color.x += dot(x, 2.0) + normalize(x) + length(x) + distance(x, 1.0) + reflect(x, 1.0) + refract(x, 1.0, 0.5) + faceforward(x, 1.0, x);
                color.y += atan(x, 2.0) + atan(x) + inversesqrt(x) + pow(x, 2.0) + exp2(x) + log2(x) + radians(x) + degrees(x);
                color.z += float(isnan(x)) + float(any(isinf(v))) + roundEven(x) + sign(x) + float(abs(-3)) + fwidth(x) + noise1(x);
                color.w += 1.0 / 0.0 + log(0.0) + sqrt(-1.0);
            }`,
    },
    {
        name: "interface blocks between the stages",
        vertex: `#version 150
            in vec4 position;
            out Surface { vec3 normal; vec2 uv[2]; } surface;
            out gl_PerVertex { vec4 gl_Position; };
            void main() { surface.normal = position.xyz; surface.uv[1] = position.xy; surface.uv[0] = vec2(0); gl_Position = position; }`,
        fragment: `#version 150
            in Surface { vec3 normal; vec2 uv[2]; };
            out vec4 color;
            void main() { color = vec4(normal, uv[0].x + uv[1].y); }`,
    },
    {
        name: "several colour outputs",
        vertex: FULLSCREEN_150,
        fragment: `#version 130
            in vec2 v_uv;
            void main() { gl_FragData[0] = vec4(v_uv, 0, 1); gl_FragData[2] = vec4(1); }`,
    },
    {
        name: "two-sided colour without the other inputs",
        vertex: "void main() { gl_Position = gl_Vertex; gl_FrontColor = gl_Color; gl_BackColor = gl_SecondaryColor; }",
        fragment: "void main() { gl_FragColor = gl_FrontFacing ? gl_Color : gl_Color.rrrr; }",
    },
    {
        name: "ES 3.00",
        vertex: `#version 300 es
            layout(location = 2) in highp vec4 position;
            out mediump vec2 v_uv;
            void main() { v_uv = position.xy; gl_Position = position; }`,
        fragment: `#version 300 es
            precision highp float;
            precision mediump sampler2D;
            uniform sampler2D image;
            in vec2 v_uv;
            layout(location = 0) out vec4 color;
            void main() { color = texture(image, v_uv); }`,
    },
];
