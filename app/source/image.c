#include "image.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "core/fsutil.h"
#include "core/texfile.h"
#include "paths.h"
#include "perf.h"
#include "store.h"

#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wsign-compare"
#pragma GCC diagnostic ignored "-Wunused-function"
#pragma GCC diagnostic ignored "-Wunused-parameter"
#pragma GCC diagnostic ignored "-Wimplicit-fallthrough"
#define STB_IMAGE_IMPLEMENTATION
#define STBI_ONLY_PNG
#define STBI_NO_HDR
#define STBI_NO_LINEAR
#define STBI_NO_STDIO /* files are read whole (read_file): stdio's small reads cost more than the decoding */
#include "../vendor/stb_image.h"
#pragma GCC diagnostic pop

/* Room for a screen of icons, a few banners and a screenshot with its thumbnails. */
#define SLOTS 48
#define MAX_SIDE 512 /* banners are 400 wide, screenshots 400x480; anything larger is refused, not scaled */
#define THUMB_STEP 4 /* a screenshot's thumbnail: 400x480 -> 100x120 */
/* Textures live in the 8 MB of linear memory, about 2.8 MB of which the screens leave free: a
 * banner takes 128 KB, a screenshot 1 MB. Past this the least recently drawn go. */
#define TEX_BUDGET (2048 * 1024)
#define JOBS 8 /* decodes waiting; past that the oldest request is dropped (scrolled past) */
#define DONE_MAX (JOBS + 1) /* and the one under way */
#define FILE_MAX (1024 * 1024)
/* Icons and banners as tiles in the main heap (~50 MB): a row scrolled to is a copy away, not a
 * read from the card. About 100 KB for a translation: room for some 120, the rest come and go. */
#define MEM_BUDGET (12 * 1024 * 1024)
#define MEM_MAX 1024
#define ICON_BYTES (32 * 1024) /* up to this it is an icon: the last to go */
#define WARM_MAX 1024
#define ABSENT_MAX 8

typedef enum { MODE_PLAIN, MODE_THUMB, MODE_SHOT } Mode;

typedef struct {
    char key[68];       /* the sha256, or "t:"/"s:" and it: a screenshot's thumbnail, in full */
    bool used, failed;
    bool pending;       /* being decoded on the image thread */
    bool missing;       /* not on the card yet (still downloading): asked again at `retry_at` */
    u32 retry_at;       /* a frame number */
    u32 last_used;
    u32 seen;           /* the frame it was last asked for */
    u64 blank_since;    /* HUB_PERF: drawn as a placeholder from this tick; 0: not */
    u32 blank_frame;    /* HUB_PERF: and last so in this frame */
    u32 bytes;          /* of its texture */
    C3D_Tex tex;
    Tex3DS_SubTexture sub;
    C2D_Image img;
} Slot;

/* A request for the image thread, and what it hands back: pixels already tiled for the GPU, so
 * the screens' thread only copies them into a texture. */
typedef struct {
    char key[68];
    char sha[65];
    Mode mode;
} Job;

typedef struct {
    char key[68];
    TexData tex;        /* no data: the file is not a picture this can show... */
    bool missing;       /* ...or not there at all */
} Done;

/* The tiles kept in memory; only the screens' thread touches them. */
typedef struct {
    char sha[65];
    TexData tex;
    u32 last_used;
} Kept;

static Slot slots[SLOTS];
static u32 clock_tick, tex_bytes, frame;
static Kept kept[MEM_MAX];
static int n_kept;
static u32 kept_bytes;

static LightLock lock;
static LightEvent wake;
static Thread worker;
static volatile bool quit;
static Job jobs[JOBS];   /* newest last: the image on screen now goes first */
static int n_jobs;
static Done done[DONE_MAX];
static int n_done;
static char warm[WARM_MAX][65]; /* a ring: files on the card to load while nothing else is asked for */
static int warm_at, n_warm;
static char arrived[ABSENT_MAX][65]; /* just downloaded: whoever waits for them asks again */
static int n_arrived;
static char absent[ABSENT_MAX][65];  /* on screen and not on the card */
static int n_absent;

static u32 pow2(u32 v)
{
    u32 p = 8;
    while (p < v)
        p <<= 1;
    return p;
}

/* A box average of THUMB_STEP x THUMB_STEP pixels: scaled by the GPU alone, the text in the
 * picture breaks into specks. */
static u8 *shrink(const u8 *px, int w, int h, int *tw, int *th)
{
    *tw = w / THUMB_STEP;
    *th = h / THUMB_STEP;
    u8 *small = *tw > 0 && *th > 0 ? malloc((size_t)*tw * *th * 4) : NULL;
    for (int y = 0; small && y < *th; y++)
        for (int x = 0; x < *tw; x++)
            for (int c = 0; c < 4; c++) {
                u32 sum = 0;
                for (int dy = 0; dy < THUMB_STEP; dy++)
                    for (int dx = 0; dx < THUMB_STEP; dx++)
                        sum += px[((y * THUMB_STEP + dy) * w + x * THUMB_STEP + dx) * 4 + c];
                small[(y * *tw + x) * 4 + c] = (u8)(sum / (THUMB_STEP * THUMB_STEP));
            }
    return small;
}

/* The whole file in one read: on an Old 3DS, stdio's buffer-sized reads of a 100 KB banner took
 * longer than decoding it. */
static u8 *read_file(const char *path, int *len)
{
    FILE *f = fopen(path, "rb");
    if (!f)
        return NULL;
    u8 *buf = NULL;
    long size = fseek(f, 0, SEEK_END) == 0 ? ftell(f) : -1;
    if (size > 0 && size <= FILE_MAX && fseek(f, 0, SEEK_SET) == 0 && (buf = malloc((size_t)size)) &&
        fread(buf, 1, (size_t)size, f) != (size_t)size) {
        free(buf);
        buf = NULL;
    }
    fclose(f);
    *len = (int)size;
    return buf;
}

/* The PNG, as tiles; a thumbnail shrunk first. */
static bool from_png(const Job *job, TexData *out, bool *missing)
{
    char path[160];
    store_image_path(path, sizeof path, job->sha);
    int len, w, h, n;
    u64 t = perf_now();
    u8 *file = read_file(path, &len);
    if (file)
        perf_since(PERF_READ, t);
    *missing = !file && !fs_exists(path);
    t = perf_now();
    u8 *px = file ? stbi_load_from_memory(file, len, &w, &h, &n, 4) : NULL;
    free(file);
    if (!px || w > MAX_SIDE || h > MAX_SIDE) {
        stbi_image_free(px);
        return false;
    }
    if (job->mode == MODE_THUMB) {
        u8 *small = shrink(px, w, h, &w, &h);
        stbi_image_free(px);
        px = small;
        if (!px)
            return false;
    }
    perf_since(PERF_DECODE, t);
    t = perf_now();
    bool ok = tex_from_rgba(out, px, w, h, job->mode == MODE_PLAIN);
    if (job->mode == MODE_THUMB)
        free(px);
    else
        stbi_image_free(px);
    perf_since(PERF_TILE, t);
    return ok;
}

static void hand_over(Done *d)
{
    LightLock_Lock(&lock);
    if (n_done < DONE_MAX)
        done[n_done++] = *d;
    else
        tex_free(&d->tex);
    LightLock_Unlock(&lock);
}

/* An icon or a banner comes from its file of tiles; the first time from the PNG, and that file is
 * made. A screenshot is always read from its PNG. */
static void decode(const Job *job)
{
    static u8 scratch[TEX_HEADER + 400 * 120 * 4]; /* a banner with transparency, the largest kept */
    Done d = {0};
    snprintf(d.key, sizeof d.key, "%s", job->key);
    char path[160];
    store_tex_path(path, sizeof path, job->sha);
    u64 t = perf_now();
    if (job->mode == MODE_PLAIN && tex_load(&d.tex, path, job->sha, scratch, sizeof scratch)) {
        perf_since(PERF_READ, t);
        hand_over(&d);
        return;
    }
    size_t len = 0;
    u8 *file = NULL;
    if (from_png(job, &d.tex, &d.missing) && job->mode == MODE_PLAIN && TEX_HEADER + d.tex.size <= sizeof scratch)
        file = tex_pack(&d.tex, job->sha, &len);
    hand_over(&d); /* the screen first, the card after */
    if (file)
        tex_write(path, file, len);
    free(file);
}

/* Below the screens: it decodes while they wait for the display. */
static void work(void *arg)
{
    (void)arg;
    while (!quit) {
        LightEvent_Wait(&wake);
        for (;;) {
            LightLock_Lock(&lock);
            if (quit || !n_jobs) {
                LightLock_Unlock(&lock);
                break;
            }
            Job job = jobs[--n_jobs];
            LightLock_Unlock(&lock);
            decode(&job);
        }
    }
}

void image_init(void)
{
    memset(slots, 0, sizeof slots);
    LightLock_Init(&lock);
    LightEvent_Init(&wake, RESET_ONESHOT);
    fs_make_parents(TEX_CACHE "/x");
    s32 prio = 0x30;
    svcGetThreadPriority(&prio, CUR_THREAD_HANDLE);
    worker = threadCreate(work, NULL, 0x10000, prio + 1, -2, false);
}

static void release(Slot *s)
{
    if (s->bytes) { /* has a texture */
        C3D_TexDelete(&s->tex);
        tex_bytes -= s->bytes;
    }
    memset(s, 0, sizeof *s);
}

void image_exit(void)
{
    if (worker) {
        quit = true;
        LightEvent_Signal(&wake);
        threadJoin(worker, U64_MAX);
        threadFree(worker);
        worker = NULL;
    }
    for (int i = 0; i < n_done; i++)
        tex_free(&done[i].tex);
    n_done = n_jobs = 0;
    for (int i = 0; i < n_kept; i++)
        tex_free(&kept[i].tex);
    n_kept = 0;
    for (int i = 0; i < SLOTS; i++)
        release(&slots[i]);
}

static Slot *find(const char *key)
{
    for (int i = 0; i < SLOTS; i++)
        if (slots[i].used && !strcmp(slots[i].key, key))
            return &slots[i];
    return NULL;
}

/* Frees the least recently drawn texture other than `keep`; false when there is none. */
static bool evict(const Slot *keep)
{
    Slot *oldest = NULL;
    for (int i = 0; i < SLOTS; i++) {
        Slot *s = &slots[i];
        if (s != keep && s->used && !s->pending && !s->failed && s->bytes &&
            (!oldest || s->last_used < oldest->last_used))
            oldest = s;
    }
    if (oldest)
        release(oldest);
    return oldest != NULL;
}

/* A free slot for `key`, or the least recently used one emptied. */
static Slot *take(const char *key)
{
    Slot *s = &slots[0];
    for (int i = 0; i < SLOTS; i++) {
        if (!slots[i].used) {
            s = &slots[i];
            break;
        }
        if (slots[i].last_used < s->last_used)
            s = &slots[i];
    }
    release(s); /* one still being decoded: its result finds no slot and is dropped */
    snprintf(s->key, sizeof s->key, "%s", key);
    s->used = true;
    s->last_used = ++clock_tick;
    return s;
}

/* The picture into the slot's texture, making room within the budget. */
static bool upload(Slot *s, const TexData *t)
{
    u32 tw = pow2(t->w), th = pow2(t->h), need = tw * th * (t->format == TEX_RGB565 ? 2 : 4);
    while (tex_bytes + need > TEX_BUDGET && evict(s))
        ;
    bool ok;
    while (!(ok = C3D_TexInit(&s->tex, (u16)tw, (u16)th, t->format == TEX_RGB565 ? GPU_RGB565 : GPU_RGBA8)) && evict(s))
        ;
    if (!ok)
        return false;
    tex_place(t, s->tex.data, tw, th);
    C3D_TexFlush(&s->tex);
    C3D_TexSetFilter(&s->tex, GPU_LINEAR, GPU_LINEAR);
    s->sub = (Tex3DS_SubTexture){t->w, t->h, 0.0f, 1.0f, (float)t->w / tw, 1.0f - (float)t->h / th};
    s->img = (C2D_Image){&s->tex, &s->sub};
    s->bytes = need;
    tex_bytes += need;
    return true;
}

static Kept *find_kept(const char *sha)
{
    for (int i = 0; i < n_kept; i++)
        if (!strcmp(kept[i].sha, sha))
            return &kept[i];
    return NULL;
}

/* Takes the tiles over. Past the budget the least recently drawn go, banners before icons. */
static void keep(const char *sha, TexData *t)
{
    if (find_kept(sha)) {
        tex_free(t);
        return;
    }
    while (n_kept && (n_kept == MEM_MAX || kept_bytes + t->size > MEM_BUDGET)) {
        Kept *out = &kept[0];
        for (int i = 1; i < n_kept; i++) {
            bool icon = kept[i].tex.size <= ICON_BYTES, out_icon = out->tex.size <= ICON_BYTES;
            if (icon != out_icon ? out_icon : kept[i].last_used < out->last_used)
                out = &kept[i];
        }
        kept_bytes -= out->tex.size;
        tex_free(&out->tex);
        *out = kept[--n_kept];
    }
    Kept *k = &kept[n_kept++];
    snprintf(k->sha, sizeof k->sha, "%.64s", sha);
    k->tex = *t;
    k->last_used = clock_tick;
    kept_bytes += t->size;
}

static void push(const char *key, const char *sha, Mode mode);

/* One more file into memory when the image thread has nothing to do. */
static void warm_next(void)
{
    char sha[65];
    for (;;) {
        LightLock_Lock(&lock);
        bool any = !n_jobs && n_warm && kept_bytes < MEM_BUDGET - 512 * 1024;
        if (any) {
            memcpy(sha, warm[warm_at], sizeof sha);
            warm_at = (warm_at + 1) % WARM_MAX;
            n_warm--;
        }
        LightLock_Unlock(&lock);
        if (!any)
            return;
        if (find_kept(sha) || find(sha))
            continue; /* here already, or on its way */
        push(sha, sha, MODE_PLAIN);
        return;
    }
}

void image_frame(void)
{
    frame++;
    Done d[DONE_MAX];
    char come[ABSENT_MAX][65];
    LightLock_Lock(&lock);
    int n = n_done, n_come = n_arrived;
    memcpy(d, done, sizeof *d * n);
    memcpy(come, arrived, sizeof *come * n_come);
    n_done = n_arrived = 0;
    n_absent = 0;
    for (int i = 0; i < SLOTS && n_absent < ABSENT_MAX; i++) /* the frame before this one drew them */
        if (slots[i].used && slots[i].missing && slots[i].seen + 1 == frame)
            snprintf(absent[n_absent++], sizeof *absent, "%.64s", slots[i].key);
    LightLock_Unlock(&lock);
    for (int i = 0; i < n; i++) {
        Slot *s = find(d[i].key);
        if (s && s->pending) {
            s->pending = false;
            s->missing = d[i].missing;
            s->retry_at = frame + 60;
            s->failed = !s->missing && (!d[i].tex.data || !upload(s, &d[i].tex));
        }
        if (d[i].tex.data && d[i].key[1] != ':')
            keep(d[i].key, &d[i].tex);
        else
            tex_free(&d[i].tex);
    }
    for (int i = 0; i < n_come; i++) {
        Slot *s = find(come[i]);
        if (s && s->missing)
            s->retry_at = frame;
    }
    warm_next();
}

static void add_warm(const char *sha) /* under the lock */
{
    for (int i = 0; i < n_warm; i++)
        if (!strcmp(warm[(warm_at + i) % WARM_MAX], sha))
            return;
    if (n_warm < WARM_MAX)
        snprintf(warm[(warm_at + n_warm++) % WARM_MAX], sizeof *warm, "%s", sha);
}

void image_warm(const char *sha)
{
    LightLock_Lock(&lock);
    add_warm(sha);
    LightLock_Unlock(&lock);
}

void image_arrived(const char *sha)
{
    LightLock_Lock(&lock);
    if (n_arrived < ABSENT_MAX) /* else its slot asks again by itself, within a second */
        snprintf(arrived[n_arrived++], sizeof *arrived, "%s", sha);
    add_warm(sha);
    LightLock_Unlock(&lock);
}

int image_absent(char (*out)[65], int max)
{
    LightLock_Lock(&lock);
    int n = n_absent < max ? n_absent : max;
    memcpy(out, absent, sizeof *out * n);
    LightLock_Unlock(&lock);
    return n;
}

static void push(const char *key, const char *sha, Mode mode)
{
    LightLock_Lock(&lock);
    if (n_jobs == JOBS) {
        /* the oldest request was scrolled past: its slot is freed, and asked again if it comes back */
        Slot *s = find(jobs[0].key);
        if (s && s->pending)
            memset(s, 0, sizeof *s);
        else if (jobs[0].mode == MODE_PLAIN)
            add_warm(jobs[0].sha); /* nobody waited for it: later */
        memmove(jobs, jobs + 1, sizeof *jobs * (JOBS - 1));
        n_jobs--;
    }
    Job *j = &jobs[n_jobs++];
    snprintf(j->key, sizeof j->key, "%s", key);
    snprintf(j->sha, sizeof j->sha, "%s", sha);
    j->mode = mode;
    LightLock_Unlock(&lock);
    LightEvent_Signal(&wake);
}

static const C2D_Image *get(const char *sha, Mode mode)
{
    if (!sha || !sha[0])
        return NULL;
    char key[68];
    snprintf(key, sizeof key, "%s%s", mode == MODE_THUMB ? "t:" : mode == MODE_SHOT ? "s:" : "", sha);
    Slot *s = find(key);
    if (s)
        s->seen = frame;
    if (s && s->missing && (s32)(frame - s->retry_at) >= 0) { /* downloaded by now? */
        s->missing = false;
        s->pending = true;
        push(key, sha, mode);
    }
    if (s) {
        s->last_used = ++clock_tick;
        return s->pending || s->failed || s->missing ? NULL : &s->img;
    }
    /* Whether the file is there yet the image thread finds out: a check here waited on the card
     * behind the thread's reads, up to 60 ms of a frame on an Old 3DS. */
    if (!worker)
        return NULL;
    if (mode == MODE_SHOT) /* 1 MB each: only the one on screen is kept */
        for (int i = 0; i < SLOTS; i++)
            if (slots[i].used && !strncmp(slots[i].key, "s:", 2))
                release(&slots[i]);
    s = take(key);
    s->seen = frame;
    Kept *k = mode == MODE_PLAIN ? find_kept(sha) : NULL;
    if (k) {
        k->last_used = clock_tick;
        s->failed = !upload(s, &k->tex);
        return s->failed ? NULL : &s->img;
    }
    s->pending = true;
    push(key, sha, mode);
    return NULL;
}

const C2D_Image *image_get(const char *sha)
{
    const C2D_Image *img = get(sha, MODE_PLAIN);
#ifdef HUB_PERF
    Slot *s = sha ? find(sha) : NULL;
    if (s && s->blank_since && frame - s->blank_frame > 1)
        s->blank_since = 0; /* it was off the screen meanwhile */
    if (s && !img) {
        if (!s->blank_since)
            s->blank_since = perf_now();
        s->blank_frame = frame;
    } else if (s && s->blank_since) {
        perf_since(s->sub.width > 100 ? PERF_WAIT_BANNER : PERF_WAIT_ICON, s->blank_since);
        s->blank_since = 0;
    }
#endif
    return img;
}

void image_prefetch(const char *sha)
{
    if (!find_kept(sha)) /* in memory it is ready enough */
        get(sha, MODE_PLAIN);
}

const C2D_Image *image_get_shot(const char *sha)
{
    return get(sha, MODE_SHOT);
}

const C2D_Image *image_get_thumb(const char *sha)
{
    return get(sha, MODE_THUMB);
}

const C2D_Image *image_get_pixels(const char *key, const u8 *rgba, int w, int h)
{
    Slot *s = find(key);
    if (s) {
        s->last_used = ++clock_tick;
        return s->failed ? NULL : &s->img;
    }
    s = take(key);
    TexData t = {0};
    s->failed = !rgba || !tex_from_rgba(&t, rgba, w, h, false) || !upload(s, &t);
    tex_free(&t);
    return s->failed ? NULL : &s->img;
}

void image_draw_turned(const C2D_Image *img, float cx, float cy, float scale, int quarters)
{
    C2D_DrawImageAtRotated(*img, cx, cy, 0.3f, quarters * (float)M_PI / 2, NULL, scale, scale);
}

void image_draw(const C2D_Image *img, float x, float y, float w, float h)
{
    /* the shapes' depth (ui.c): a badge drawn after the banner lands on top of it */
    C2D_DrawImageAt(*img, x, y, 0.3f, NULL, w / img->subtex->width, h / img->subtex->height);
}
