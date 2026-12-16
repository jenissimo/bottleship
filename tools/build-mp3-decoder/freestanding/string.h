#ifndef BS_MP3_STRING_H
#define BS_MP3_STRING_H
#include <stddef.h>
void *memcpy(void *restrict dst, const void *restrict src, size_t count);
void *memset(void *dst, int byte, size_t count);
void *memmove(void *dst, const void *src, size_t count);
int memcmp(const void *first, const void *second, size_t count);
#endif
