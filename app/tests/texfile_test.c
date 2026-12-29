/* Host test of source/core/texfile.c: tiles, the compact format and what a damaged file does. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../source/core/fsutil.h"
#include "../source/core/texfile.h"

#define SHA_A "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
#define SHA_B "aaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

static int failures;

static void expect(int ok, const char *what)
{
    printf("%s %s\n", ok ? "ok  " : "FAIL", what);
    if (!ok)
        failures++;
}

/* Where the GPU looks for (x, y) in a texture `tw` wide, in pixels. */
static uint32_t at(int x, int y, uint32_t tw)
{
    uint32_t m = 0;
    for (int b = 0; b < 3; b++)
        m |= (uint32_t)((x >> b & 1) << (2 * b) | (y >> b & 1) << (2 * b + 1));
    return ((uint32_t)(y / 8) * (tw / 8) + (uint32_t)(x / 8)) * 64 + m;
}

static uint8_t *picture(int w, int h, int alpha)
{
    uint8_t *px = malloc((size_t)w * h * 4);
    for (int y = 0; y < h; y++)
        for (int x = 0; x < w; x++) {
            uint8_t *p = px + (y * w + x) * 4;
            p[0] = (uint8_t)(x * 5);
            p[1] = (uint8_t)(y * 7);
            p[2] = (uint8_t)(x + y);
            p[3] = (uint8_t)(x == 0 && y == 0 ? alpha : 255);
        }
    return px;
}

static int close_to(int a, int b, int by)
{
    return abs(a - b) <= by;
}

static int same565(const uint16_t *tex, uint32_t tw, const uint8_t *px, int w, int h)
{
    for (int y = 0; y < h; y++)
        for (int x = 0; x < w; x++) {
            uint16_t v = tex[at(x, y, tw)];
            const uint8_t *p = px + (y * w + x) * 4;
            if (!close_to((v >> 11) * 255 / 31, p[0], 9) || !close_to((v >> 5 & 63) * 255 / 63, p[1], 5) ||
                !close_to((v & 31) * 255 / 31, p[2], 9))
                return 0;
        }
    return 1;
}

int main(int argc, char **argv)
{
    const char *dir = argc > 1 ? argv[1] : "build/texfile_sd";
    char path[256];
    snprintf(path, sizeof path, "%s/aaaaaaaa.tex", dir);
    fs_remove_tree(dir);
    fs_make_parents(path);
    static uint8_t scratch[300 * 1024];
    TexData t, back;

    uint8_t *px = picture(20, 13, 255); /* neither side a multiple of 8 */
    expect(tex_from_rgba(&t, px, 20, 13, true) && t.format == TEX_RGB565 && t.size == 24 * 16 * 2, "opaque: RGB565");
    uint16_t *tex16 = malloc(64 * 32 * 2);
    tex_place(&t, tex16, 64, 32);
    expect(same565(tex16, 64, px, 20, 13), "opaque: every pixel where the GPU reads it");
    expect(tex16[at(20, 5, 64)] == tex16[at(19, 5, 64)] && tex16[at(7, 13, 64)] == tex16[at(7, 12, 64)],
           "the edge repeats past the picture");

    size_t len = 0;
    uint8_t *bytes = tex_pack(&t, SHA_A, &len);
    expect(bytes && len == TEX_HEADER + t.size, "pack");
    expect(!tex_load(&back, path, SHA_A, scratch, sizeof scratch), "load: no file");
    expect(tex_write(path, bytes, len) && tex_load(&back, path, SHA_A, scratch, sizeof scratch), "write, load");
    expect(back.w == 20 && back.h == 13 && back.format == t.format && back.size == t.size &&
               !memcmp(back.data, t.data, t.size),
           "load: the same picture");
    tex_free(&back);
    expect(!tex_load(&back, path, SHA_B, scratch, sizeof scratch), "load: made from another picture");
    expect(!tex_load(&back, path, SHA_A, scratch, len - 1), "load: larger than the buffer");
    expect(tex_write(path, bytes, len - 1) && !tex_load(&back, path, SHA_A, scratch, sizeof scratch), "load: cut short");
    expect(tex_write(path, bytes, 10) && !tex_load(&back, path, SHA_A, scratch, sizeof scratch), "load: no whole header");
    bytes[4] ^= 0xFF;
    expect(tex_write(path, bytes, len) && !tex_load(&back, path, SHA_A, scratch, sizeof scratch), "load: another version");
    bytes[4] ^= 0xFF;
    expect(tex_write(path, bytes, len) && tex_load(&back, path, SHA_A, scratch, sizeof scratch), "write over a bad file");
    tex_free(&back);
    free(bytes);
    tex_free(&t);

    expect(tex_from_rgba(&t, px, 20, 13, false) && t.format == TEX_RGBA8, "not compact: RGBA8");
    tex_free(&t);
    free(px);

    px = picture(400, 120, 255);
    expect(tex_from_rgba(&t, px, 400, 120, true) && t.size == 400 * 120 * 2, "banner: 96000 bytes");
    free(tex16);
    tex16 = malloc(512 * 128 * 2);
    tex_place(&t, tex16, 512, 128);
    expect(same565(tex16, 512, px, 400, 120), "banner: every pixel");
    tex_free(&t);
    memset(px, 255, 400 * 120 * 4);
    tex_from_rgba(&t, px, 400, 120, true);
    int white = 1;
    for (uint32_t i = 0; i < t.size; i++)
        white = white && t.data[i] == 0xFF;
    expect(white, "white stays white");
    tex_free(&t);
    free(px);
    free(tex16);

    px = picture(48, 48, 10);
    expect(tex_from_rgba(&t, px, 48, 48, true) && t.format == TEX_RGBA8 && t.size == 48 * 48 * 4, "transparent: RGBA8");
    uint8_t *tex32 = malloc(64 * 64 * 4);
    tex_place(&t, tex32, 64, 64);
    int same = 1;
    for (int y = 0; y < 48; y++)
        for (int x = 0; x < 48; x++) {
            const uint8_t *p = px + (y * 48 + x) * 4, *q = tex32 + at(x, y, 64) * 4;
            same = same && q[0] == p[3] && q[1] == p[2] && q[2] == p[1] && q[3] == p[0]; /* A, B, G, R */
        }
    expect(same, "transparent: every pixel, exact");
    tex_free(&t);
    free(tex32);
    free(px);

    printf(failures ? "%d FAILED\n" : "all passed\n", failures);
    return failures != 0;
}
