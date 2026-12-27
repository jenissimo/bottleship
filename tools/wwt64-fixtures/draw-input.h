#pragma once

typedef struct Vertex {
    float position[4];
    float color[4];
} Vertex;

#ifdef __cplusplus
extern "C"
#endif
unsigned game_step(unsigned keys, unsigned *out, const Vertex **vertices);
