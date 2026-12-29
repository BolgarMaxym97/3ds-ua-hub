/* Timings of the catalog for a test build: make app EXTRA_CFLAGS=-DHUB_PERF writes a "perf" line
 * into hub.log every few seconds. In a release build all of it is empty. */
#ifndef PERF_H
#define PERF_H

#include <3ds.h>

typedef enum {
    PERF_CPU,         /* a frame's work on the screens' thread */
    PERF_GPU,         /* a frame's drawing */
    PERF_WAIT_ICON,   /* an icon on screen: from its first placeholder to the picture */
    PERF_WAIT_BANNER,
    PERF_READ,        /* the image thread: the file, ... */
    PERF_DECODE,      /* ...the PNG, ... */
    PERF_TILE,        /* ...into the GPU's order */
    PERF_LIST,        /* app_rebuild_list */
    PERF_STATES,      /* refresh_states: what is installed */
    PERF_ARRIVE,      /* app_update taking over a catalog or the games, all of it */
    PERF_CHECK,       /* app_check */
    PERF_SPACE,       /* the probe thread: free space, ... */
    PERF_DIRS,        /* ...a game's folders */
    PERF_KEYBOARD,    /* the system keyboard: the person typing, not a stall */
    PERF_KINDS,
} PerfKind;

#ifdef HUB_PERF
void perf_init(void);
u64 perf_now(void);
void perf_since(PerfKind kind, u64 began);
void perf_ms(PerfKind kind, float ms);
/* Once a frame: writes the line when it is time to. */
void perf_report(void);
#else
static inline void perf_init(void) {}
static inline u64 perf_now(void) { return 0; }
static inline void perf_since(PerfKind kind, u64 began) { (void)kind, (void)began; }
static inline void perf_ms(PerfKind kind, float ms) { (void)kind, (void)ms; }
static inline void perf_report(void) {}
#endif

#endif
