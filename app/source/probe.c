#include "probe.h"

#include <stdio.h>

#include "core/fsutil.h"
#include "job.h"
#include "paths.h"
#include "perf.h"

static LightLock lock;
static LightEvent wake;
static Thread thread;
static volatile bool quit;
static volatile int gen;

/* under the lock */
static bool want_space, want_title;
static u64 space, title;
static ProbeAnswer mod, backup;

static bool there(const char *format, u64 title_id)
{
    char dir[96];
    snprintf(dir, sizeof dir, format, (unsigned long long)title_id);
    return fs_is_dir(dir);
}

static void work(void *arg)
{
    (void)arg;
    while (!quit) {
        LightLock_Lock(&lock);
        bool ask_title = want_title, ask_space = !want_title && want_space;
        u64 id = title;
        if (ask_title)
            want_title = false;
        if (ask_space)
            want_space = false;
        LightLock_Unlock(&lock);
        if (ask_title) {
            u64 began = perf_now();
            bool m = there("sdmc:/luma/titles/%016llX", id), b = there("sdmc:" HUB_SUBDIR "/backup/%016llX", id);
            perf_since(PERF_DIRS, began);
            LightLock_Lock(&lock);
            if (id == title && !want_title) { /* else asked about another, or anew, meanwhile */
                mod = m ? PROBE_YES : PROBE_NO;
                backup = b ? PROBE_YES : PROBE_NO;
                gen++;
            }
            LightLock_Unlock(&lock);
        } else if (ask_space) {
            u64 began = perf_now();
            u64 bytes = job_sd_free();
            perf_since(PERF_SPACE, began);
            LightLock_Lock(&lock);
            space = bytes;
            gen++;
            LightLock_Unlock(&lock);
        } else {
            LightEvent_Wait(&wake);
        }
    }
}

void probe_init(void)
{
    LightLock_Init(&lock);
    LightEvent_Init(&wake, RESET_ONESHOT);
    s32 prio = 0x30;
    svcGetThreadPriority(&prio, CUR_THREAD_HANDLE);
    thread = threadCreate(work, NULL, 0x4000, prio + 2, -2, false); /* as the catalog's (hub.c) */
}

void probe_exit(void)
{
    if (!thread)
        return;
    quit = true;
    LightEvent_Signal(&wake);
    threadJoin(thread, U64_MAX);
    threadFree(thread);
    thread = NULL;
}

void probe_space_again(void)
{
    LightLock_Lock(&lock);
    want_space = true;
    LightLock_Unlock(&lock);
    LightEvent_Signal(&wake);
}

u64 probe_space(void)
{
    LightLock_Lock(&lock);
    u64 bytes = space;
    LightLock_Unlock(&lock);
    return bytes;
}

static ProbeAnswer about(u64 title_id, const ProbeAnswer *answer)
{
    LightLock_Lock(&lock);
    bool ask = title != title_id;
    if (ask) {
        title = title_id;
        mod = backup = PROBE_ASKING;
        want_title = true;
    }
    ProbeAnswer a = *answer;
    LightLock_Unlock(&lock);
    if (ask)
        LightEvent_Signal(&wake);
    return a;
}

ProbeAnswer probe_mod(u64 title_id)
{
    return about(title_id, &mod);
}

ProbeAnswer probe_backup(u64 title_id)
{
    return about(title_id, &backup);
}

void probe_forget(void)
{
    LightLock_Lock(&lock);
    title = 0;
    LightLock_Unlock(&lock);
}

int probe_gen(void)
{
    return gen;
}
