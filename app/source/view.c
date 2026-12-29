#include "view.h"

#include <stdlib.h>
#include <string.h>
#include <strings.h>

/* The next letter of a UTF-8 string, folded for comparing; 0 at its end. */
static unsigned next_folded(const char **p)
{
    static const char latin1[] = "aaaaaa\0ceeeeiiii\0nooooo\0\0uuuuy\0\0"; /* U+00C0-DF, U+00E0-FF: 0 as it is */
    const unsigned char *s = (const unsigned char *)*p;
    unsigned c = *s;
    int more = c < 0xC0 ? 0 : c < 0xE0 ? 1 : c < 0xF0 ? 2 : 3;
    if (!c)
        return 0;
    if (more)
        c &= 0x3Fu >> more;
    for (s++; more && (*s & 0xC0) == 0x80; s++, more--)
        c = c << 6 | (*s & 0x3Fu);
    *p = (const char *)s;
    if (!c) /* broken UTF-8, not the end */
        return 0xFFFD;
    if (c >= 'A' && c <= 'Z')
        return c + 0x20;
    if (c >= 0xC0 && c <= 0xFF && latin1[(c - 0xC0) & 0x1F])
        return (unsigned char)latin1[(c - 0xC0) & 0x1F];
    if (c >= 0x410 && c <= 0x42F)
        return c + 0x20;
    if (c >= 0x400 && c <= 0x40F) /* Є І Ї */
        return c + 0x50;
    if (c == 0x490) /* Ґ */
        return 0x491;
    if (c == 0x2BC || c == 0x2019)
        return '\'';
    return c;
}

/* `word` up to a space or its end, anywhere in `text`? */
static bool has_word(const char *text, const char *word)
{
    for (;;) {
        const char *t = text, *w = word;
        unsigned want;
        while ((want = next_folded(&w)) && want != ' ' && want == next_folded(&t))
            ;
        if (!want || want == ' ')
            return true;
        if (!next_folded(&text))
            return false;
    }
}

bool text_matches(const char *query, const char *a, const char *b)
{
    for (;;) {
        while (*query == ' ')
            query++;
        if (!*query)
            return true;
        if (!has_word(a, query) && !has_word(b, query))
            return false;
        while (*query && *query != ' ')
            query++;
    }
}

static bool shown(const CatItem *it, ItemState state, bool game_here, const ViewOpts *opts, Tab tab)
{
    if (tab == TAB_INSTALLED && state == ITEM_NEW)
        return false;
    if (tab == TAB_UPDATES && state != ITEM_UPDATE)
        return false;
    if (opts->kinds == KINDS_PATCH && it->kind != KIND_PATCH)
        return false;
    if (opts->kinds == KINDS_CIA && it->kind != KIND_CIA)
        return false;
    if (opts->kinds == KINDS_MY_GAMES && (it->kind != KIND_PATCH || !game_here))
        return false;
    return text_matches(opts->query, it->title, it->authors);
}

/* qsort has no context argument in C99: the catalog being sorted, for the comparators. */
static const Catalog *sorting;
static SortOrder sort_order;

static int compare(const void *a, const void *b)
{
    int i = *(const int *)a, j = *(const int *)b;
    const CatItem *x = &sorting->items[i], *y = &sorting->items[j];
    if (x->pinned != y->pinned)
        return x->pinned ? -1 : 1;
    if (sort_order == SORT_POPULAR && x->installs != y->installs)
        return x->installs > y->installs ? -1 : 1;
    if (sort_order == SORT_NAME || sort_order == SORT_POPULAR) {
        int c = strcasecmp(x->title, y->title);
        if (c)
            return c;
    }
    return i - j; /* the catalog's own order: newest first, and a stable tie-break */
}

int view_build(const Catalog *cat, const ItemState *states, const bool *game_here, const ViewOpts *opts, int *out)
{
    int n = 0;
    for (int i = 0; i < cat->n; i++)
        if (shown(&cat->items[i], states[i], game_here[i], opts, opts->tab))
            out[n++] = i;
    sorting = cat;
    sort_order = opts->sort;
    qsort(out, (size_t)n, sizeof *out, compare);
    return n;
}

int view_count(const Catalog *cat, const ItemState *states, const bool *game_here, const ViewOpts *opts, Tab tab)
{
    int n = 0;
    for (int i = 0; i < cat->n; i++)
        n += shown(&cat->items[i], states[i], game_here[i], opts, tab);
    return n;
}
