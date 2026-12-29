/* Host test of source/view.c: tabs, the search, the kind filter and the three sort orders. */
#include <stdio.h>
#include <string.h>

#include "../source/view.h"

static int failures;

static void expect(int ok, const char *what)
{
    printf("%s %s\n", ok ? "ok  " : "FAIL", what);
    if (!ok)
        failures++;
}

static CatItem item(const char *title, Kind kind, int installs)
{
    CatItem it;
    memset(&it, 0, sizeof it);
    strcpy(it.title, title);
    it.kind = kind;
    it.installs = installs;
    return it;
}

int main(void)
{
    /* in the catalog's order: newest first */
    CatItem items[] = {
        item("Zelda: Ocarina of Time 3D", KIND_PATCH, 5),
        item("Super Mario 3D Land", KIND_PATCH, 40),
        item("Гра у форматі CIA", KIND_CIA, 2),
        item("animal Crossing: New Leaf", KIND_PATCH, 40),
    };
    Catalog cat = {.items = items, .n = 4};
    ItemState states[] = {ITEM_UPDATE, ITEM_INSTALLED, ITEM_INSTALLED, ITEM_NEW};
    bool here[] = {false, true, true, true}; /* the CIA's own title is there too */
    int out[4];

    ViewOpts all = {TAB_ALL, KINDS_ALL, SORT_NEW, ""};
    int n = view_build(&cat, states, here, &all, out);
    expect(n == 4 && out[0] == 0 && out[1] == 1 && out[2] == 2 && out[3] == 3, "all: catalog order, newest first");

    ViewOpts installed = {TAB_INSTALLED, KINDS_ALL, SORT_NEW, ""};
    n = view_build(&cat, states, here, &installed, out);
    expect(n == 3 && out[0] == 0 && out[1] == 1 && out[2] == 2, "installed: includes the ones with updates");

    ViewOpts updates = {TAB_UPDATES, KINDS_ALL, SORT_NEW, ""};
    n = view_build(&cat, states, here, &updates, out);
    expect(n == 1 && out[0] == 0, "updates: only the ones with a newer version");

    ViewOpts cia = {TAB_ALL, KINDS_CIA, SORT_NEW, ""};
    n = view_build(&cat, states, here, &cia, out);
    expect(n == 1 && out[0] == 2, "kind: CIA only");

    ViewOpts patches = {TAB_ALL, KINDS_PATCH, SORT_NEW, ""};
    expect(view_build(&cat, states, here, &patches, out) == 3, "kind: patches only");

    ViewOpts mine = {TAB_ALL, KINDS_MY_GAMES, SORT_NEW, ""};
    n = view_build(&cat, states, here, &mine, out);
    expect(n == 2 && out[0] == 1 && out[1] == 3, "my games: patches whose game is here, no CIA");
    expect(view_count(&cat, states, here, &mine, TAB_INSTALLED) == 1 && view_count(&cat, states, here, &mine, TAB_UPDATES) == 0,
           "my games: the tabs count it");

    ViewOpts by_name = {TAB_ALL, KINDS_ALL, SORT_NAME, ""};
    n = view_build(&cat, states, here, &by_name, out);
    expect(n == 4 && out[0] == 3 && out[1] == 1 && out[2] == 0 && out[3] == 2,
           "name: A-Z, case does not matter, Cyrillic after Latin");

    ViewOpts popular = {TAB_ALL, KINDS_ALL, SORT_POPULAR, ""};
    n = view_build(&cat, states, here, &popular, out);
    expect(n == 4 && out[0] == 3 && out[1] == 1 && out[2] == 0 && out[3] == 2, "popular: most installs, ties by name");

    expect(view_count(&cat, states, here, &all, TAB_INSTALLED) == 3 && view_count(&cat, states, here, &all, TAB_UPDATES) == 1,
           "count: per tab");
    expect(view_count(&cat, states, here, &cia, TAB_INSTALLED) == 1, "count: tabs respect the kind filter");

    items[2].pinned = true; /* the CIA, last by name and by popularity */
    n = view_build(&cat, states, here, &by_name, out);
    expect(n == 4 && out[0] == 2 && out[1] == 3 && out[2] == 1 && out[3] == 0, "pinned: first by name, the rest A-Z");
    n = view_build(&cat, states, here, &popular, out);
    expect(n == 4 && out[0] == 2 && out[1] == 3, "pinned: first by popularity");
    n = view_build(&cat, states, here, &all, out);
    expect(n == 4 && out[0] == 2 && out[1] == 0 && out[2] == 1 && out[3] == 3, "pinned: first by newest");
    items[2].pinned = false;

    expect(text_matches("mario", "Super Mario 3D Land", ""), "search: case does not matter");
    expect(text_matches("LAND  super ", "Super Mario 3D Land", ""), "search: every word, in any order, extra spaces");
    expect(!text_matches("mario kart", "Super Mario 3D Land", ""), "search: a missing word");
    expect(text_matches("mario quest", "Super Mario 3D Land", "Side Quest"), "search: title and authors together");
    expect(text_matches("їжак ҐАНОК", "ЇЖАК і ґанок", "") && text_matches("ЄВА ігор", "єва", "Ігор"), "search: Cyrillic case");
    expect(!text_matches("гра", "Ера", "вар"), "search: Cyrillic letters differ");
    expect(text_matches("pokemon", "Pokémon X", "") && text_matches("POKÉMON", "pokemon", ""), "search: accents");
    expect(text_matches("п'ять", "Пʼять", "") && text_matches("п’ять", "п'ять", ""), "search: any apostrophe");
    expect(!text_matches("marioo", "Mario", "") && !text_matches("x", "", ""), "search: longer than the text");
    expect(text_matches("", "Mario", "") && text_matches("  ", "", ""), "search: no words finds all");
    expect(!text_matches("x", "\xD0", "\xE2\x80") && !text_matches("\xF0", "a", ""), "search: broken UTF-8 stays inside");

    strcpy(items[1].authors, "Side Quest");
    strcpy(items[3].authors, "Side Quest");
    ViewOpts found = {TAB_ALL, KINDS_ALL, SORT_NAME, "side quest"};
    n = view_build(&cat, states, here, &found, out);
    expect(n == 2 && out[0] == 3 && out[1] == 1, "search: by authors, sorted");
    found.tab = TAB_INSTALLED;
    expect(view_build(&cat, states, here, &found, out) == 1 && out[0] == 1, "search: inside the tab");
    expect(view_count(&cat, states, here, &found, TAB_ALL) == 2 && view_count(&cat, states, here, &found, TAB_UPDATES) == 0,
           "search: the tabs count it");
    found.kinds = KINDS_CIA;
    expect(view_count(&cat, states, here, &found, TAB_ALL) == 0, "search: together with the filter");

    Catalog empty = {.items = NULL, .n = 0};
    expect(view_build(&empty, states, here, &all, out) == 0, "empty catalog");

    printf("%s\n", failures ? "FAILED" : "all passed");
    return failures != 0;
}
