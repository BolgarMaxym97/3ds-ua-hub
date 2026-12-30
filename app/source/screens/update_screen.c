/* The Hub's own new version: what is new, then "Оновити" (JOB_SELF, on SCREEN_PROGRESS) or
 * "Пізніше"; and once it is in the system, the restart into it. A .3dsx only says how to update. */
#include <stdio.h>
#include <string.h>

#include "../store.h"
#include "../ui.h"
#include "common.h"

static const Rect update_button = {14, 40, BOTTOM_W - 28, 56};
static const Rect later_button = {14, 108, BOTTOM_W - 28, 40};
static const Rect manual_button = {14, 152, BOTTOM_W - 28, 40}; /* a .3dsx: under the steps */

static Rect leave_button(void)
{
    return app_can_self_update() ? later_button : manual_button;
}

/* Opened by itself at start: leaving puts the version off. From a button it is only "back". */
static bool offered(const App *app)
{
    return app->update_back == SCREEN_SPLASH || app->update_back == SCREEN_CHECK;
}

static int targets(const App *app, Target *out)
{
    if (app->self_updated || app_can_self_update()) {
        out[0] = (Target){update_button, 13};
        if (app->self_updated)
            return 1;
        out[1] = (Target){later_button, 11};
        return 2;
    }
    out[0] = (Target){manual_button, 11};
    return 1;
}

static void update(App *app, const Input *in)
{
    if (app->self_updated) { /* the running app's files are the old version's: nowhere to go but out */
        if (in->tapped && rect_hit(update_button, in->tap_x, in->tap_y))
            app_restart(app);
        return;
    }
    const CatRelease *r = app_release(app);
    if (!r) { /* a fresh catalog no longer has it */
        app_leave_update(app);
        return;
    }
    Rect leave = leave_button();
    if (in->down & KEY_B || (in->tapped && rect_hit(leave, in->tap_x, in->tap_y))) {
        store_put_off(r->version);
        app_leave_update(app);
    } else if (in->tapped && app_can_self_update() && rect_hit(update_button, in->tap_x, in->tap_y)) {
        app_self_update(app);
    }
}

/* The notes, a dot before each line, as many as fit. */
static void draw_notes(float y, const char *notes)
{
    const float px = 11, line = px * 1.32f, x = 36, w = TOP_W - x - 24;
    while (*notes) {
        char text[sizeof ((CatRelease *)0)->notes];
        size_t n = strcspn(notes, "\n");
        snprintf(text, sizeof text, "%.*s", (int)n, notes);
        notes += n + (notes[n] == '\n');
        int lines = (int)((SCREEN_H - 6 - y) / line);
        if (!text[0])
            continue;
        if (lines < 1)
            return;
        ui_circle(28, y + 8, 2, COL_BLUE);
        y += ui_text_wrap_lines(x, y, w, px, FONT_BOLD, COL_BODY, text, lines) + 4;
    }
}

static void draw_top(const App *app)
{
    char line[96], size[16];
    if (app->self_updated) {
        ui_circle(48, 48, 24, COL_GREEN);
        ui_icon(ICON_CHECK, 48, 48, 26, COL_WHITE);
        ui_text(86, 28, 19, FONT_HEAVY, COL_INK, "3DS UA Hub оновлено");
        snprintf(line, sizeof line, "v%s · було v" APP_VERSION, app->job.version);
        ui_text(86, 54, 11, FONT_BOLD, COL_MUTED, line);
        ui_text_wrap(24, 96, TOP_W - 48, 12, FONT_BOLD, COL_BODY,
                     "Нова версія вже в системі. Перезапустіть застосунок, щоб відкрити її. Встановлені переклади на місці.");
        return;
    }
    const CatRelease *r = app_release(app);
    if (!r)
        return;
    ui_logo(24, 16, 48);
    ui_text(86, 18, 19, FONT_HEAVY, COL_INK, "Є нова версія 3DS UA Hub");
    format_size(size, sizeof size, r->size);
    snprintf(line, sizeof line, "v%s · у вас v" APP_VERSION " · %s", r->version, size);
    ui_text(86, 44, 11, FONT_BOLD, COL_MUTED, line);
    if (r->notes[0]) {
        ui_text(24, 80, 13, FONT_HEAVY, COL_INK, "Що нового");
        draw_notes(102, r->notes);
    }
}

static void draw_bottom(const App *app)
{
    if (app->self_updated) {
        ui_text(14, 14, 13, FONT_HEAVY, COL_INK, "Лишилося перезапустити");
        draw_button2(update_button, BTN_PRIMARY, ICON_UPDATE, "Перезапустити", "застосунок закриється й відкриється знову");
        static const char *const hints[] = {"A", "Перезапустити", NULL};
        draw_hints(hints);
        return;
    }
    const CatRelease *r = app_release(app);
    if (!r)
        return;
    const char *leave = offered(app) ? "Пізніше" : "Назад";
    if (app_can_self_update()) {
        char label[40];
        snprintf(label, sizeof label, "Оновити до v%s", r->version);
        ui_text(14, 14, 13, FONT_HEAVY, COL_INK, "Оновлення застосунку");
        draw_button2(update_button, BTN_PRIMARY, ICON_UPDATE, label, "потім застосунок перезапуститься");
        ui_text_wrap(14, 160, BOTTOM_W - 28, 10.5f, FONT_BOLD, COL_MUTED,
                     "Встановлені переклади не зачіпаються. Оновити можна й згодом: кнопка є в каталозі та в Допомозі.");
    } else {
        ui_text(14, 14, 13, FONT_HEAVY, COL_INK, "Як оновити");
        float y = 38;
        y += draw_numbered(14, y, BOTTOM_W - 28, 1,
                           "Завантажте 3ds-ua-hub.3dsx: через Universal-Updater або на комп'ютері з сайту 3ds.uagamehub.com.") + 8;
        draw_numbered(14, y, BOTTOM_W - 28, 2, "Замініть ним файл у SD:/3ds/ і відкрийте застосунок знову.");
    }
    draw_button(leave_button(), BTN_SECONDARY, offered(app) ? ICON_CROSS : ICON_LIST, leave, 13);
    const char *hints[] = {"A", "Вибрати", "B", leave, NULL};
    draw_hints(app_can_self_update() ? hints : hints + 2);
}

const Screen screen_update = {.update = update, .draw_top = draw_top, .draw_bottom = draw_bottom, .targets = targets};
