/* Fixed buffers keep the decoder independent of any host allocator. */
#include <stddef.h>
#include <stdint.h>
#include "string.h"

void *memcpy(void *restrict dst, const void *restrict src, size_t count) {
    unsigned char *out = dst;
    const unsigned char *in = src;
    for (size_t i = 0; i < count; ++i) out[i] = in[i];
    return dst;
}

void *memset(void *dst, int byte, size_t count) {
    unsigned char *out = dst;
    for (size_t i = 0; i < count; ++i) out[i] = (unsigned char)byte;
    return dst;
}

void *memmove(void *dst, const void *src, size_t count) {
    unsigned char *out = dst;
    const unsigned char *in = src;
    if ((uintptr_t)out <= (uintptr_t)in) {
        for (size_t i = 0; i < count; ++i) out[i] = in[i];
    } else {
        for (size_t i = count; i != 0; --i) out[i - 1] = in[i - 1];
    }
    return dst;
}

int memcmp(const void *first, const void *second, size_t count) {
    const unsigned char *a = first, *b = second;
    for (size_t i = 0; i < count; ++i) {
        if (a[i] != b[i]) return (int)a[i] - (int)b[i];
    }
    return 0;
}

#define MINIMP3_IMPLEMENTATION
#define MINIMP3_ONLY_MP3
#define MINIMP3_NO_SIMD
#include "vendor/minimp3.h"

enum { INPUT_CAPACITY = 4096 };
static mp3dec_t decoder;
static unsigned char input[INPUT_CAPACITY];
static mp3d_sample_t output[MINIMP3_MAX_SAMPLES_PER_FRAME];

#define EXPORT(name) __attribute__((export_name(#name)))

EXPORT(mp3_state) mp3dec_t *mp3_state(void) { return &decoder; }
EXPORT(mp3_state_size) int mp3_state_size(void) { return sizeof(decoder); }
EXPORT(mp3_input) unsigned char *mp3_input(void) { return input; }
EXPORT(mp3_output) mp3d_sample_t *mp3_output(void) { return output; }

EXPORT(mp3_decode) int mp3_decode(int bytes, int expected_rate, int expected_channels) {
    if (bytes <= 0 || bytes > INPUT_CAPACITY) return -1;
    mp3dec_frame_info_t info = {0};
    const int frames = mp3dec_decode_frame(&decoder, input, bytes, output, &info);
    if (info.frame_offset || info.frame_bytes != bytes ||
        info.hz != expected_rate || info.channels != expected_channels) return -1;
    return frames;
}
