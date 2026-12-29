/* What the screens need to know from the SD card, asked on a thread of its own: on an Old 3DS the
 * card can take seconds to answer, while the hub reads the games or downloads. */
#ifndef PROBE_H
#define PROBE_H

#include <3ds.h>
#include <stdbool.h>

typedef enum { PROBE_ASKING, PROBE_NO, PROBE_YES } ProbeAnswer;

void probe_init(void);
void probe_exit(void);

/* The free space again: it may have changed. The last answer stands until the new one comes. */
void probe_space_again(void);
/* Free bytes, 0 while not known. An install checks for itself again (job.c). */
u64 probe_space(void);

/* About one game at a time: another title ID asks anew. */
ProbeAnswer probe_mod(u64 title_id);    /* a folder of its own in luma/titles */
ProbeAnswer probe_backup(u64 title_id); /* a mod the Hub put aside for it */
/* Folders came or went: the next question is asked anew. */
void probe_forget(void);

/* Changes when an answer comes. */
int probe_gen(void);

#endif
