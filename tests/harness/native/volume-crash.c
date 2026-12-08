#define _GNU_SOURCE
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <unistd.h>

/* Link only into the synthetic test broker. Production has no fault switch. */
extern char *program_invocation_short_name;
int __real_fsetxattr(int, const char *, const void *, size_t, int);
int __real_renameat(int, const char *, int, const char *);

static void die(void) {
    kill(getpid(), SIGKILL);
    _exit(99);
}
int __wrap_fsetxattr(int fd, const char *key, const void *value, size_t size, int flags) {
    const char *point = getenv("B1_CRASH_POINT");
    if (point && !strcmp(point, "before-marker") && !strcmp(key, "user.fec.volume.generation")) die();
    return __real_fsetxattr(fd, key, value, size, flags);
}
int __wrap_renameat(int from, const char *source, int to, const char *target) {
    int pointer = !strcmp(target, "current");
    if (pointer && !strcmp(program_invocation_short_name, "volume-crash-before-pointer")) die();
    int result = __real_renameat(from, source, to, target);
    if (!result && pointer && !strcmp(program_invocation_short_name, "volume-crash-after-pointer")) die();
    return result;
}
