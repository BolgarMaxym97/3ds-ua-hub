/*
 * Pictures ready for the GPU: 8x8 Morton-ordered tiles, kept on the card so a PNG is decoded only
 * once. Plain C, no libctru: tests/texfile_test.c runs it on the computer.
 */
#ifndef CORE_TEXFILE_H
#define CORE_TEXFILE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef enum { TEX_RGBA8, TEX_RGB565 } TexFormat;

typedef struct {
    uint16_t format;    /* TexFormat */
    uint16_t w, h;      /* of the picture; the tiles cover it rounded up to 8 */
    uint32_t size;      /* of `data`, bytes */
    uint8_t *data;      /* heap; rows of tiles, top first */
} TexData;

#define TEX_HEADER 80

/* RGBA rows to tiles. With `compact` an opaque picture becomes RGB565, dithered: half the memory
 * and the reading. False when out of memory. */
bool tex_from_rgba(TexData *out, const uint8_t *px, int w, int h, bool compact);
void tex_free(TexData *t);

/* The tiles into a tex_w x tex_h texture at least as large as the picture. The pixels next to the
 * picture repeat its edge: the GPU's filter reads one past it. */
void tex_place(const TexData *t, void *dst, uint32_t tex_w, uint32_t tex_h);

/* The file's bytes (malloc'd, *len of them), or NULL. `sha` is the source picture's, 64 hex digits. */
uint8_t *tex_pack(const TexData *t, const char *sha, size_t *len);
/* Written aside and renamed once whole; the directory must exist. */
bool tex_write(const char *path, const uint8_t *bytes, size_t len);
/* False when there is no such file, it is cut short, or it was made from another picture. The file is
 * read into `scratch`, an icon in one call, a banner in two; one that does not fit is refused. */
bool tex_load(TexData *out, const char *path, const char *sha, uint8_t *scratch, size_t scratch_size);

#endif
