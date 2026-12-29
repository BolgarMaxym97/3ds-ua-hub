#include "texfile.h"

#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define VERSION 1
#define SHA_LEN 64
#define FIRST_READ 0x4000 /* an icon whole: most of the files, in one call */

/* As it lies in the file; the console and the computers that test it are little-endian. */
typedef struct {
    char magic[4];
    uint16_t version, format, w, h;
    char sha[SHA_LEN];
    uint32_t size;
} Header;

_Static_assert(sizeof(Header) == TEX_HEADER, "the header's size is part of the format");

static uint32_t up8(uint32_t v)
{
    return (v + 7) & ~7u;
}

static uint32_t bytes_per_pixel(uint16_t format)
{
    return format == TEX_RGB565 ? 2 : 4;
}

/* A pixel's place among tiles `tiles_w` to a row. */
static uint32_t place(uint32_t x, uint32_t y, uint32_t tiles_w)
{
    return (((y >> 3) * tiles_w + (x >> 3)) << 6) +
           ((x & 1) | ((y & 1) << 1) | ((x & 2) << 1) | ((y & 2) << 2) | ((x & 4) << 2) | ((y & 4) << 3));
}

static bool opaque(const uint8_t *px, int w, int h)
{
    for (int i = 0; i < w * h; i++)
        if (px[i * 4 + 3] != 255)
            return false;
    return true;
}

/* 8 bits to 5 and 6 for each step of a 4x4 ordered dither: plain rounding leaves bands on a
 * banner's sky. */
static uint8_t to5[16][256], to6[16][256];

static void make_tables(void)
{
    static const uint8_t bayer[16] = {0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5};
    if (to5[0][255])
        return;
    for (int i = 0; i < 16; i++)
        for (int v = 0; v < 256; v++) {
            /* v * 31 / 255 plus the threshold, (2b + 1) / 32, rounded down */
            to6[i][v] = (uint8_t)((v * 63 * 32 + (2 * bayer[i] + 1) * 255) / (255 * 32));
            to5[i][v] = (uint8_t)((v * 31 * 32 + (2 * bayer[i] + 1) * 255) / (255 * 32));
        }
}

bool tex_from_rgba(TexData *out, const uint8_t *px, int w, int h, bool compact)
{
    memset(out, 0, sizeof *out);
    out->w = (uint16_t)w;
    out->h = (uint16_t)h;
    out->format = compact && opaque(px, w, h) ? TEX_RGB565 : TEX_RGBA8;
    out->size = up8((uint32_t)w) * up8((uint32_t)h) * bytes_per_pixel(out->format);
    void *data = calloc(1, out->size);
    out->data = data;
    if (!data)
        return false;
    uint32_t tiles_w = up8((uint32_t)w) / 8;
    if (out->format == TEX_RGB565) {
        make_tables();
        uint16_t *dst = data;
        for (int y = 0; y < h; y++)
            for (int x = 0; x < w; x++, px += 4) {
                int d = (y & 3) << 2 | (x & 3);
                dst[place((uint32_t)x, (uint32_t)y, tiles_w)] =
                    (uint16_t)(to5[d][px[0]] << 11 | to6[d][px[1]] << 5 | to5[d][px[2]]);
            }
    } else {
        uint32_t *dst = data;
        for (int y = 0; y < h; y++)
            for (int x = 0; x < w; x++, px += 4)
                dst[place((uint32_t)x, (uint32_t)y, tiles_w)] =
                    (uint32_t)px[0] << 24 | (uint32_t)px[1] << 16 | (uint32_t)px[2] << 8 | px[3];
    }
    return true;
}

void tex_free(TexData *t)
{
    free(t->data);
    memset(t, 0, sizeof *t);
}

void tex_place(const TexData *t, void *dst, uint32_t tex_w, uint32_t tex_h)
{
    uint32_t bpp = bytes_per_pixel(t->format), tiles_w = tex_w / 8;
    uint32_t from = up8(t->w) * 8 * bpp, to = tex_w * 8 * bpp; /* a row of tiles */
    uint8_t *out = dst;
    memset(out, 0, (size_t)tex_w * tex_h * bpp);
    for (uint32_t row = 0; row < up8(t->h) / 8; row++)
        memcpy(out + row * to, t->data + row * from, from);
    for (uint32_t y = 0; t->w < tex_w && y < t->h; y++)
        memcpy(out + place(t->w, y, tiles_w) * bpp, out + place(t->w - 1u, y, tiles_w) * bpp, bpp);
    for (uint32_t x = 0; t->h < tex_h && x < t->w; x++)
        memcpy(out + place(x, t->h, tiles_w) * bpp, out + place(x, t->h - 1u, tiles_w) * bpp, bpp);
}

uint8_t *tex_pack(const TexData *t, const char *sha, size_t *len)
{
    if (strlen(sha) != SHA_LEN)
        return NULL;
    Header head = {.magic = {'H', 'T', 'E', 'X'}, .version = VERSION, .format = t->format, .w = t->w, .h = t->h, .size = t->size};
    memcpy(head.sha, sha, SHA_LEN);
    uint8_t *bytes = malloc(sizeof head + t->size);
    if (!bytes)
        return NULL;
    memcpy(bytes, &head, sizeof head);
    memcpy(bytes + sizeof head, t->data, t->size);
    *len = sizeof head + t->size;
    return bytes;
}

/* On its own descriptors, not through fsutil: that keeps state (the last directory seen) which the
 * image thread must not share with an install under way. */
bool tex_write(const char *path, const uint8_t *bytes, size_t len)
{
    char part[256];
    if (snprintf(part, sizeof part, "%s.part", path) >= (int)sizeof part)
        return false;
    int fd = open(part, O_WRONLY | O_CREAT | O_TRUNC, 0666);
    if (fd < 0)
        return false;
    bool ok = write(fd, bytes, len) == (ssize_t)len;
    ok = close(fd) == 0 && ok;
    if (ok) {
        remove(path); /* sdmc: does not rename onto an existing name */
        ok = rename(part, path) == 0;
    }
    if (!ok)
        remove(part);
    return ok;
}

bool tex_load(TexData *out, const char *path, const char *sha, uint8_t *scratch, size_t scratch_size)
{
    memset(out, 0, sizeof *out);
    int fd = open(path, O_RDONLY);
    if (fd < 0)
        return false;
    ssize_t got = read(fd, scratch, scratch_size < FIRST_READ ? scratch_size : FIRST_READ);
    if (got == FIRST_READ && scratch_size > FIRST_READ) {
        ssize_t more = read(fd, scratch + got, scratch_size - FIRST_READ);
        got = more < 0 ? more : got + more;
    }
    close(fd);
    Header head;
    if (got < (ssize_t)sizeof head)
        return false;
    memcpy(&head, scratch, sizeof head);
    if (memcmp(head.magic, "HTEX", 4) || head.version != VERSION || head.format > TEX_RGB565 || !head.w || !head.h ||
        strlen(sha) != SHA_LEN || memcmp(head.sha, sha, SHA_LEN) ||
        head.size != up8(head.w) * up8(head.h) * bytes_per_pixel(head.format) || (size_t)got != sizeof head + head.size)
        return false;
    uint8_t *data = malloc(head.size);
    if (!data)
        return false;
    memcpy(data, scratch + sizeof head, head.size);
    *out = (TexData){head.format, head.w, head.h, head.size, data};
    return true;
}
