#include "perf.h"

#ifdef HUB_PERF

#include <stdio.h>
#include <string.h>

#include "hublog.h"

#define EVERY_MS 5000
#define FRAME_MS 16.7f

typedef struct {
    u32 n;
    float sum, max;
} Stat;

static LightLock lock;
static Stat stats[PERF_KINDS];
static u32 late; /* frames whose CPU work alone took longer than a frame */
static u64 last;

void perf_init(void)
{
    LightLock_Init(&lock);
    last = osGetTime();
}

u64 perf_now(void)
{
    return svcGetSystemTick();
}

void perf_ms(PerfKind kind, float ms)
{
    LightLock_Lock(&lock);
    Stat *s = &stats[kind];
    s->n++;
    s->sum += ms;
    if (ms > s->max)
        s->max = ms;
    if (kind == PERF_CPU && ms > FRAME_MS)
        late++;
    LightLock_Unlock(&lock);
}

void perf_since(PerfKind kind, u64 began)
{
    perf_ms(kind, (float)((svcGetSystemTick() - began) / CPU_TICKS_PER_MSEC));
}

void perf_report(void)
{
    if (osGetTime() - last < EVERY_MS)
        return;
    static const char *const names[] = {"cpu", "gpu", "icon", "banner", "read", "png", "tile", "list", "states", "arrive", "check", "space", "dirs", "keyboard"};
    Stat s[PERF_KINDS];
    LightLock_Lock(&lock);
    memcpy(s, stats, sizeof s);
    memset(stats, 0, sizeof stats);
    u32 slow = late;
    late = 0;
    LightLock_Unlock(&lock);
    /* name count:average/worst, in ms */
    char line[160];
    int n = snprintf(line, sizeof line, "late %lu", (unsigned long)slow);
    for (int i = 0; i < PERF_KINDS; i++) {
        if (!s[i].n)
            continue;
        if (n > 125) { /* no room for one more: another line */
            hublog_add("perf", APP_VERSION, "ok", line);
            n = snprintf(line, sizeof line, "...");
        }
        n += snprintf(line + n, sizeof line - n, " %s %lu:%.0f/%.0f", names[i], (unsigned long)s[i].n,
                      s[i].sum / s[i].n, s[i].max);
    }
    hublog_add("perf", APP_VERSION, "ok", line);
    last = osGetTime();
}

#endif
