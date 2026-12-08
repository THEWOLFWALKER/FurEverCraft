#define _GNU_SOURCE
#include <errno.h>
#include <dirent.h>
#include <fcntl.h>
#include <linux/openat2.h>
#include <linux/magic.h>
#include <linux/fs.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/ioctl.h>
#include <poll.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/vfs.h>
#include <sys/xattr.h>
#include <unistd.h>

/* Operator-only Linux/ext4 data broker. No commands, mounts or ambient model input. */
#define BYTE_LIMIT (8u * 1024u * 1024u)
#define ENTRY_LIMIT 1024u
#define DEPTH_LIMIT 16u
#define PATH_LIMIT 4096u
#define RESOLVE_FLAGS (RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV)
#define UNSAFE "workspace-volume-unsafe-path"
#define ENTRY "workspace-volume-unsafe-entry"
#define CHANGED "workspace-volume-source-changed"
#define IO "workspace-volume-io-failed"
#define UNAVAILABLE "workspace-volume-unavailable"

struct endpoint { int parent, fd; char leaf[256]; struct stat stat; };
struct item { char *path; struct stat stat, dest; };
struct inventory { unsigned entries; size_t bytes; struct item rows[ENTRY_LIMIT]; };
static const char *error;
static int saved_export_parent = -1;
static char saved_export_tmp[34];
static int saved_volume = -1;
static int saved_create_parent = -1;
static char saved_create_tmp[34];
static char saved_stage[34];
static bool committed;
static struct stat created_stage, created_export, created_create;
static bool have_stage, have_export, have_create;

static bool set_error(const char *code) { if (!error) error = code; return false; }
static int close_bad(int fd, const char *code) { if (fd >= 0) close(fd); set_error(code); return -1; }
static int open_safe(int root, const char *path, unsigned flags) {
    struct open_how how = { .flags = flags | O_CLOEXEC, .resolve = RESOLVE_FLAGS };
    int fd = (int)syscall(SYS_openat2, root, path, &how, sizeof(how));
    if (fd < 0 && (errno == ENOSYS || errno == EINVAL || errno == EPERM)) set_error(UNAVAILABLE);
    return fd;
}
static bool fs_ok(int fd) {
    struct statfs fs;
    return (fstatfs(fd, &fs) == 0 && (unsigned long)fs.f_type == EXT4_SUPER_MAGIC) || set_error(UNAVAILABLE);
}
static bool same(const struct stat *a, const struct stat *b) { return a->st_dev == b->st_dev && a->st_ino == b->st_ino; }
static bool unchanged(const struct stat *a, const struct stat *b) {
    return same(a,b) && a->st_mode == b->st_mode && a->st_nlink == b->st_nlink && a->st_size == b->st_size &&
        a->st_uid == b->st_uid && a->st_gid == b->st_gid &&
        a->st_ctim.tv_sec == b->st_ctim.tv_sec && a->st_ctim.tv_nsec == b->st_ctim.tv_nsec &&
        a->st_mtim.tv_sec == b->st_mtim.tv_sec && a->st_mtim.tv_nsec == b->st_mtim.tv_nsec;
}
static bool id_ok(const char *s) {
    if (strlen(s) != 32) return false;
    for (size_t i = 0; i < 32; i++) if (!strchr("0123456789abcdef", s[i])) return false;
    return true;
}
static bool random_id(char out[33]) {
    unsigned char bytes[16];
    if (getrandom(bytes, sizeof(bytes), 0) != (ssize_t)sizeof(bytes)) return set_error(IO);
    for (size_t i = 0; i < sizeof(bytes); i++) snprintf(out + i*2, 3, "%02x", bytes[i]);
    return true;
}
static bool name_ok(const char *s) { return *s && strcmp(s,".") && strcmp(s,".."); }
static bool dir_features(int fd) {
    long flags=0;
    return (ioctl(fd,FS_IOC_GETFLAGS,&flags)==0 && !(flags & (FS_CASEFOLD_FL|FS_ENCRYPT_FL))) || set_error(UNAVAILABLE);
}
static bool trusted_dir(int fd, bool private, bool allow_sticky) {
    struct stat st;
    if (fstat(fd,&st) || !S_ISDIR(st.st_mode)) return set_error(UNSAFE);
    if (!dir_features(fd)) return false;
    uid_t uid = geteuid();
    if (private) return (st.st_uid == uid && (st.st_mode & 07777) == 0700) || set_error(UNSAFE);
    return ((st.st_uid == uid || st.st_uid == 0) &&
        (!(st.st_mode & 0022) || (allow_sticky && (st.st_mode & S_ISVTX) && st.st_uid == 0))) || set_error(UNSAFE);
}
static bool directory_at(int parent, const char *leaf, struct stat *st) {
    return fstatat(parent, leaf, st, AT_SYMLINK_NOFOLLOW) == 0 && S_ISDIR(st->st_mode);
}
/* Absolute trusted operator path; no symlink/bind/mount crossings, including ancestors. */
static bool endpoint(const char *path, struct endpoint *out, bool existing, bool private) {
    size_t len = strnlen(path, PATH_LIMIT);
    if (len < 2 || len >= PATH_LIMIT || path[0] != '/' || path[len-1] == '/') return set_error(UNSAFE);
    int fd = open("/", O_RDONLY|O_DIRECTORY|O_CLOEXEC);
    if (fd < 0) return set_error(UNAVAILABLE);
    if (!fs_ok(fd) || !trusted_dir(fd,false,false)) { close(fd); return false; }
    for (const char *part = path + 1;;) {
        const char *slash = strchr(part,'/');
        size_t size = slash ? (size_t)(slash-part) : strlen(part);
        char name[256];
        if (!size || size >= sizeof(name)) { close(fd); return set_error(UNSAFE); }
        memcpy(name,part,size); name[size] = 0;
        if (!name_ok(name)) { close(fd); return set_error(UNSAFE); }
        if (!slash) { out->parent = fd; strcpy(out->leaf,name); break; }
        int next = open_safe(fd,name,O_RDONLY|O_DIRECTORY);
        close(fd);
        if (next < 0) return set_error(UNSAFE);
        if (!trusted_dir(next,false,true)) { close(next); return false; }
        fd = next; part = slash+1;
    }
    if (!existing) return trusted_dir(out->parent,true,false);
    int target = open_safe(out->parent,out->leaf,O_RDONLY|O_DIRECTORY);
    if (target < 0) return set_error(UNSAFE);
    out->fd = target;
    return trusted_dir(target,private,false) && !fstat(target,&out->stat);
}
static void close_endpoint(struct endpoint *e) { if (e->fd >= 0) close(e->fd); if (e->parent >= 0) close(e->parent); }
static bool endpoint_still(const char *path, const struct endpoint *original, bool existing, bool private) {
    struct endpoint current = { .parent=-1,.fd=-1 };
    struct stat a,b;
    bool ok = endpoint(path,&current,existing,private) && !fstat(current.parent,&a) && !fstat(original->parent,&b) && same(&a,&b) &&
        (!existing || same(&original->stat,&current.stat));
    close_endpoint(&current);
    return ok || set_error(CHANGED);
}
/* No overlap between state and operator endpoints, by directory ancestry, not by path strings. */
static bool not_under(int dir, const struct stat *forbidden) {
    int fd = dup(dir);
    if (fd < 0) return set_error(IO);
    for (unsigned i=0;i<PATH_LIMIT/2;i++) {
        struct stat here, up;
        if (fstat(fd,&here) || same(&here,forbidden)) { close(fd); return set_error(UNSAFE); }
        int parent = openat(fd,"..",O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
        if (parent < 0 || fstat(parent,&up)) { close(fd); if (parent>=0) close(parent); return set_error(UNSAFE); }
        close(fd);
        if (same(&here,&up)) { close(parent); return true; }
        fd = parent;
    }
    close(fd); return set_error(UNSAFE);
}
static bool plain(const struct stat *st) {
    return st->st_uid == geteuid() && !(st->st_mode & 0022) &&
        ((S_ISREG(st->st_mode) && st->st_nlink == 1 && st->st_size >= 0) || S_ISDIR(st->st_mode));
}
static bool write_all(int fd, const void *buf, size_t len) {
    const char *p = buf;
    while (len) {
        ssize_t done = write(fd,p,len);
        if (done < 0 && errno == EINTR) continue;
        if (done <= 0) return set_error(IO);
        p += done; len -= (size_t)done;
    }
    return true;
}
static bool copy_bytes(int src, int dst, const struct stat *before) {
    unsigned char block[16384];
    off_t remaining = before->st_size;
    while (remaining > 0) {
        size_t wanted = remaining > (off_t)sizeof(block) ? sizeof(block) : (size_t)remaining;
        ssize_t n = read(src,block,wanted);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return set_error(CHANGED);
        if (!write_all(dst,block,(size_t)n)) return false;
        remaining -= n;
    }
    struct stat st;
    return (read(src,block,1) == 0 && fstat(src,&st) == 0 && unchanged(before,&st)) || set_error(CHANGED);
}
/* A verified procfs handle reopens an already type-checked, pinned inode; neither path
 * replacement nor a special file under the original name can change the opened object. */
static int read_pinned(int pinned) {
    int proc = open("/proc/self/fd", O_RDONLY|O_DIRECTORY|O_CLOEXEC);
    struct statfs fs;
    char number[32]; snprintf(number,sizeof(number),"%d",pinned);
    int fd = (proc >= 0 && fstatfs(proc,&fs)==0 && (unsigned long)fs.f_type==PROC_SUPER_MAGIC)
        ? openat(proc,number,O_RDONLY|O_NONBLOCK|O_NOCTTY|O_CLOEXEC) : -1;
    if (proc>=0) close(proc);
    if (fd<0) set_error(UNAVAILABLE);
    return fd;
}
/* O_PATH type-pins entries first. Reopen plain regular files through the root and compare
 * the observed descriptor before reading a byte; O_NONBLOCK and O_NOCTTY are defense in depth. */
static bool copy_tree(int root, int from, int to, const char *path, unsigned depth, struct inventory *inv) {
    if (!dir_features(from) || !dir_features(to)) return false;
    int dup_dir = dup(from);
    if (dup_dir < 0) return set_error(IO);
    DIR *dir = fdopendir(dup_dir);
    if (!dir) { close(dup_dir); return set_error(IO); }
    bool ok = true;
    for (;;) {
        errno = 0;
        const struct dirent *entry = readdir(dir);
        if (!entry) { if (errno) ok=set_error(IO); break; }
        if (!name_ok(entry->d_name)) continue;
        if (depth >= DEPTH_LIMIT || inv->entries >= ENTRY_LIMIT) { ok=set_error("workspace-volume-quota"); break; }
        char rel[PATH_LIMIT];
        int length = snprintf(rel,sizeof(rel),"%s%s%s",path,*path?"/":"",entry->d_name);
        if (length < 0 || (size_t)length >= sizeof(rel)) { ok=set_error("workspace-volume-quota"); break; }
        int pinned = open_safe(root,rel,O_PATH);
        struct stat observed, via_parent;
        if (pinned < 0 || fstat(pinned,&observed) || fstatat(from,entry->d_name,&via_parent,AT_SYMLINK_NOFOLLOW) || !unchanged(&observed,&via_parent) || !plain(&observed)) {
            close_bad(pinned,ENTRY); ok=false; break;
        }
        bool folder = S_ISDIR(observed.st_mode);
        if (!folder && (uintmax_t)observed.st_size > BYTE_LIMIT - inv->bytes) { close(pinned); ok=set_error("workspace-volume-quota"); break; }
        struct item *item = &inv->rows[inv->entries++];
        item->path = strdup(rel); item->stat = observed;
        if (!item->path) { close(pinned); ok=set_error(IO); break; }
        int src = folder ? openat(pinned,".",O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC) : read_pinned(pinned);
        struct stat opened;
        close(pinned);
        if (src < 0 || fstat(src,&opened) || !unchanged(&observed,&opened)) { close_bad(src,CHANGED); ok=false; break; }
        int dest;
        if (folder) {
            if (mkdirat(to,entry->d_name,0700)) { close(src); ok=set_error(IO); break; }
            dest=open_safe(to,entry->d_name,O_RDONLY|O_DIRECTORY);
        } else {
            inv->bytes+=(size_t)observed.st_size;
            dest=openat(to,entry->d_name,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC, (observed.st_mode&0100)?0700:0600);
        }
        if (dest<0) { close(src); ok=set_error(IO); break; }
        ok = (folder ? copy_tree(root,src,dest,rel,depth+1,inv) : copy_bytes(src,dest,&observed));
        if (ok && (fsync(dest) || fstat(dest,&item->dest))) ok=set_error(IO);
        close(dest); close(src);
        if (!ok) break;
    }
    closedir(dir);
    return ok;
}
static bool inventory_still(int root, const struct stat *before, const struct inventory *inv, bool destination) {
    for (unsigned i=0;i<inv->entries;i++) {
        int fd = open_safe(root,inv->rows[i].path,O_PATH);
        struct stat current;
        bool ok = fd>=0 && fstat(fd,&current)==0 && unchanged(&current,destination?&inv->rows[i].dest:&inv->rows[i].stat);
        if (fd>=0) close(fd);
        if (!ok) return set_error(CHANGED);
    }
    struct stat current;
    return (fstat(root,&current)==0 && unchanged(before,&current)) || set_error(CHANGED);
}
static void free_inventory(struct inventory *inv) { for (unsigned i=0;i<inv->entries;i++) free(inv->rows[i].path); }
static bool generation_marker(int fd, const char *name) {
    char tag[34];
    // The marker survives t<id> -> g<id> promotion; both names are tied to the same ID.
    return fgetxattr(fd,"user.fec.volume.generation",tag,sizeof(tag))==33 && tag[0]=='g' && !memcmp(tag+1,name+1,32);
}
static bool remove_tree(int parent, const char *name, unsigned depth, const struct stat *expected, bool marked) {
    if (depth>DEPTH_LIMIT+2) return set_error(IO);
    int fd = open_safe(parent,name,O_RDONLY|O_DIRECTORY);
    if (fd<0) return errno == ENOENT || set_error(IO);
    if (!trusted_dir(fd,true,false)) { close(fd); return false; }
    struct stat opened;
    if (fstat(fd,&opened) || (expected && !same(expected,&opened)) || (marked && !generation_marker(fd,name))) {
        close(fd); return set_error(CHANGED);
    }
    DIR *dir = fdopendir(fd);
    if (!dir) { close(fd); return set_error(IO); }
    bool ok = true;
    unsigned count = 0;
    for (;;) {
        errno=0;
        const struct dirent *e = readdir(dir);
        if (!e) { if (errno) ok=set_error(IO); break; }
        if (!name_ok(e->d_name)) continue;
        if (++count>ENTRY_LIMIT) { ok=set_error(IO); break; }
        struct stat st;
        if (fstatat(fd,e->d_name,&st,AT_SYMLINK_NOFOLLOW)) { ok=set_error(IO); break; }
        if (S_ISDIR(st.st_mode)) ok=remove_tree(fd,e->d_name,depth+1,&st,false);
        else ok=unlinkat(fd,e->d_name,0)==0 || set_error(IO);
        if (!ok) break;
    }
    if (ok) {
        struct stat by_name, by_fd;
        ok=directory_at(parent,name,&by_name) && fstat(fd,&by_fd)==0 && same(&by_fd,&by_name) &&
            unlinkat(parent,name,AT_REMOVEDIR)==0;
        if (!ok) set_error(IO);
    }
    closedir(dir); return ok;
}
static bool rename_no_replace(int parent, const char *source, const char *target) {
    if (syscall(SYS_renameat2,parent,source,parent,target,RENAME_NOREPLACE)==0) return true;
    if (errno==EEXIST || errno==ENOTEMPTY) return set_error("workspace-volume-target-exists");
    if (errno==EINVAL || errno==ENOSYS || errno==EOPNOTSUPP) return set_error(UNAVAILABLE);
    return set_error(IO);
}
static bool sync_published(int dir) {
    return fsync(dir)==0 || set_error("workspace-volume-publication-unknown");
}
static bool read_current(int dir, char generation[33]) {
    int pinned = open_safe(dir,"current",O_PATH);
    struct stat st, after;
    if (pinned<0 || fstat(pinned,&st) || !S_ISREG(st.st_mode) || !plain(&st) || st.st_size!=32) {
        close_bad(pinned,IO);
        return false;
    }
    int fd = read_pinned(pinned);
    close(pinned);
    if (fd<0) return false;
    bool ok=read(fd,generation,32)==32 && fstat(fd,&after)==0 && unchanged(&st,&after);
    close(fd); generation[32]=0;
    return (ok && id_ok(generation)) || set_error(IO);
}
static bool write_pointer(int vol, const char *generation, bool *published) {
    // Never unlink or reuse a fixed pending name left by an unknown process/version.
    char nonce[33], pending[34];
    if (!random_id(nonce)) return false;
    snprintf(pending,sizeof(pending),"p%s",nonce);
    int fd = openat(vol,pending,O_CREAT|O_EXCL|O_WRONLY|O_CLOEXEC|O_NOFOLLOW,0600);
    if (fd<0) return set_error(IO);
    bool ok=write_all(fd,generation,32) && fsync(fd)==0;
    close(fd);
    if (!ok || renameat(vol,pending,vol,"current")) { unlinkat(vol,pending,0); return set_error(IO); }
    *published=true;
    return sync_published(vol);
}
static bool lease(int vol, bool writer) {
    // flock the already-bound volume directory inode: no replaceable lock pathname or PID file.
    if (flock(vol,(writer?LOCK_EX:LOCK_SH)|LOCK_NB)) {
        return set_error(errno==EWOULDBLOCK?"workspace-volume-busy":IO);
    }
    return true;
}
static bool cleanup(int vol, const char *current) {
    int scan = open_safe(vol,".",O_RDONLY|O_DIRECTORY);
    if (scan<0) return set_error(IO);
    DIR *dir=fdopendir(scan);
    if (!dir) { close(scan); return set_error(IO); }
    bool ok=true;
    for (unsigned walked=0; walked<4096; walked++) {
        errno=0;
        const struct dirent *e=readdir(dir);
        if (!e) { if (errno) ok=set_error(IO); break; }
        const char *n=e->d_name;
        if ((n[0]!='g' && n[0]!='t') || !id_ok(n+1) || !strcmp(n+1,current)) continue;
        // A matching name alone never authorizes deletion. An orphan with incomplete or
        // unknown provenance is left alone, without blocking this writer or consuming a
        // work slot. Probe without causing a speculative candidate error to escape.
        const char *prior=error;
        int fd=open_safe(vol,n,O_RDONLY|O_DIRECTORY);
        struct stat st;
        bool owned=fd>=0 && trusted_dir(fd,true,false) && !fstat(fd,&st) && generation_marker(fd,n);
        error=prior;
        if (fd>=0) close(fd);
        if (owned && !remove_tree(vol,n,0,&st,true)) { ok=false; break; }
    }
    closedir(dir); return ok;
}
static bool mark_generation(int fd, const char *canonical) {
    return trusted_dir(fd,true,false) &&
        ((!fsetxattr(fd,"user.fec.volume.generation",canonical,33,XATTR_CREATE) && generation_marker(fd,canonical)) ||
         set_error(UNAVAILABLE)) && (fsync(fd)==0 || set_error(IO));
}
static bool promote_generation(int vol, const char *temporary, const char *canonical, int fd) {
    struct stat pinned, named;
    if (!generation_marker(fd,canonical) || fstat(fd,&pinned) ||
        !directory_at(vol,temporary,&named) || !same(&pinned,&named)) return set_error(CHANGED);
    return rename_no_replace(vol,temporary,canonical);
}
static void report(const char *id, const char *generation, bool stage) {
    printf("{%s\"workspaceId\":\"%s\",\"generation\":\"%s\"}\n", stage ? "\"state\":\"staged\"," : "", id, generation);
}
#define PIN_BYTES 65536u
static bool pin_bound(const char *state_path, const struct endpoint *state, const char *id,
                      const struct stat *volume, int vol, const char *name, const struct stat *generation) {
    struct stat found;
    return (endpoint_still(state_path,state,true,true) && directory_at(state->fd,id,&found) && same(volume,&found) &&
        directory_at(vol,name,&found) && same(generation,&found)) || set_error(CHANGED);
}
static bool pin_relative(const char *path) {
    size_t size=strnlen(path,PATH_LIMIT);
    if (!size || size>=PATH_LIMIT) return set_error(UNSAFE);
    unsigned depth=0;
    for (const char *at=path;;) {
        const char *slash=strchr(at,'/');
        size_t len=slash ? (size_t)(slash-at) : strlen(at);
        if (!len || len>255 || ++depth>DEPTH_LIMIT || (len==1 && at[0]=='.') ||
            (len==2 && !memcmp(at,"..",2))) return set_error(UNSAFE);
        if (!slash) return true;
        at=slash+1;
    }
}
static bool pin_read(const char *state_path, const struct endpoint *state, const char *id, int vol,
                     const char *generation, const char *expected, const char *path, const char *duration) {
    if (!id_ok(expected)) return set_error("workspace-volume-invalid-id");
    if (strcmp(generation,expected)) return set_error("workspace-volume-pin-stale");
    if (!pin_relative(path)) return false;
    if (!*duration || strnlen(duration,6)>5 || strspn(duration,"0123456789")!=strlen(duration)) return set_error(UNSAFE);
    long ms=strtol(duration,NULL,10);
    if (ms<=0 || ms>30000) return set_error(UNSAFE);
    char name[34]; snprintf(name,sizeof(name),"g%s",generation);
    struct stat volume_stat, gen_stat, file_stat, observed;
    int root=open_safe(vol,name,O_RDONLY|O_DIRECTORY);
    if (root<0 || fstat(vol,&volume_stat) || !trusted_dir(root,true,false) || !generation_marker(root,name) ||
        fstat(root,&gen_stat) || !pin_bound(state_path,state,id,&volume_stat,vol,name,&gen_stat)) return set_error(CHANGED);
    int pinned=open_safe(root,path,O_PATH);
    if (pinned<0 || fstat(pinned,&file_stat) || !S_ISREG(file_stat.st_mode) || !plain(&file_stat)) return set_error(ENTRY);
    if ((uintmax_t)file_stat.st_size>PIN_BYTES) return set_error("workspace-volume-quota");
    printf("{\"state\":\"pinned\",\"workspaceId\":\"%s\",\"generation\":\"%s\"}\n",id,generation);
    if (fflush(stdout)) return set_error(IO);
    struct pollfd wait={.fd=STDIN_FILENO,.events=POLLIN};
    char control[2];
    if (poll(&wait,1,(int)ms)<=0 || read(STDIN_FILENO,control,sizeof(control))!=1 || control[0]!='r') {
        return set_error("workspace-volume-pin-aborted");
    }
    int data=read_pinned(pinned);
    if (data<0 || fstat(data,&observed) || !unchanged(&file_stat,&observed)) return set_error(CHANGED);
    unsigned char buf[PIN_BYTES];
    size_t size=(size_t)file_stat.st_size, used=0;
    while (used<size) {
        ssize_t n=read(data,buf+used,size-used);
        if (n<0 && errno==EINTR) continue;
        if (n<=0) return set_error(CHANGED);
        used+=(size_t)n;
    }
    unsigned char extra;
    char current[33];
    int latest=open_safe(root,path,O_PATH);
    if (read(data,&extra,1)!=0 || fstat(data,&observed) || !unchanged(&file_stat,&observed) ||
        latest<0 || fstat(latest,&observed) || !unchanged(&file_stat,&observed) ||
        !pin_bound(state_path,state,id,&volume_stat,vol,name,&gen_stat) ||
        !generation_marker(root,name) || !read_current(vol,current) || strcmp(current,generation)) return set_error(CHANGED);
    // FD 3 carries only bounded file bytes. stdout carries only static broker control.
    return write_all(3,buf,size) || set_error(IO);
}
static bool run(int argc, char **argv) {
    const char *mode=argv[1], *state_path=argv[2];
    bool create=!strcmp(mode,"create"), inspect=!strcmp(mode,"inspect"), pin=!strcmp(mode,"pin-read"),
        stage_in=!strcmp(mode,"stage-import"), stage_out=!strcmp(mode,"stage-export"),
        snapshot=!strcmp(mode,"job-snapshot"), stage=stage_in || stage_out, importing=stage_in || !strcmp(mode,"import"),
        exporting=snapshot || stage_out || !strcmp(mode,"export");
    if ((create && argc!=3) || (inspect && argc!=4) || ((importing || exporting) && argc!=(snapshot?6:5)) ||
        (pin && argc!=7) || (!create && !inspect && !pin && !importing && !exporting)) return set_error("workspace-volume-invalid-command");
    if (!create && !id_ok(argv[3])) return set_error("workspace-volume-invalid-id");
    struct endpoint state={.parent=-1,.fd=-1};
    if (create) {
        bool ok=endpoint(state_path,&state,false,true);
        if (!ok) return false;
        int r=mkdirat(state.parent,state.leaf,0700);
        if (r && errno!=EEXIST) return set_error(IO);
        if (!r && fsync(state.parent)) return set_error(IO);
        close_endpoint(&state); state.parent=-1;
    }
    if (!endpoint(state_path,&state,true,true) || !fs_ok(state.fd)) return false;
    char workspace[33], generation[33], old[33], dirname[34], canonical[34];
    if (create) { if (!random_id(workspace)) return false; }
    else strcpy(workspace,argv[3]);
    int vol;
    if (create) {
        char worktmp[34]; snprintf(worktmp,sizeof(worktmp),"t%s",workspace);
        if (mkdirat(state.fd,worktmp,0700)) return set_error(IO);
        saved_create_parent=state.fd; strcpy(saved_create_tmp,worktmp);
        vol=open_safe(state.fd,worktmp,O_RDONLY|O_DIRECTORY);
        if (vol<0 || fstat(vol,&created_create)) return set_error(IO);
        have_create=true;
        if (!random_id(generation)) return false;
        snprintf(dirname,sizeof(dirname),"t%s",generation);
        snprintf(canonical,sizeof(canonical),"g%s",generation);
        if (mkdirat(vol,dirname,0700)) return set_error(IO);
        int empty=open_safe(vol,dirname,O_RDONLY|O_DIRECTORY);
        if (empty<0 || !mark_generation(empty,canonical) || !promote_generation(vol,dirname,canonical,empty) || fsync(vol)) {
            return set_error(IO);
        }
        close(empty);
        bool initialized=false;
        if (!write_pointer(vol,generation,&initialized) || !endpoint_still(state_path,&state,true,true) ||
            !rename_no_replace(state.fd,worktmp,workspace)) return false;
        committed=true;
        if (!sync_published(state.fd)) return false;
        report(workspace,generation,false); return true;
    }
    vol=open_safe(state.fd,workspace,O_RDONLY|O_DIRECTORY);
    if (vol<0) return set_error("workspace-volume-not-found");
    if (!trusted_dir(vol,true,false)) return false;
    if (!inspect && !lease(vol,importing)) return false;
    if (!read_current(vol,old)) return false;
    if (inspect) { report(workspace,old,false); return true; }
    if (pin) return pin_read(state_path,&state,workspace,vol,old,argv[4],argv[5],argv[6]);
    if (snapshot && (!id_ok(argv[5]) || strcmp(old,argv[5]))) return set_error("workspace-volume-pin-stale");
    struct stat volume_stat;
    if (fstat(vol,&volume_stat)) return set_error(IO);
    struct endpoint external={.parent=-1,.fd=-1};
    if (!endpoint(argv[4],&external,importing,false)) return false;
    int source, dest;
    struct stat before;
    if (importing) {
        if (!not_under(external.fd,&state.stat) || !not_under(state.fd,&external.stat)) return false;
        if (!cleanup(vol,old) || !random_id(generation)) return false;
        snprintf(dirname,sizeof(dirname),"t%s",generation);
        snprintf(canonical,sizeof(canonical),"g%s",generation);
        if (mkdirat(vol,dirname,0700)) return set_error(IO);
        saved_volume=vol; strcpy(saved_stage,dirname);
        dest=open_safe(vol,dirname,O_RDONLY|O_DIRECTORY);
        if (dest<0 || fstat(dest,&created_stage)) return set_error(IO);
        have_stage=true;
        if (!mark_generation(dest,canonical)) return false;
        source=external.fd; before=external.stat;
    } else {
        if (!not_under(external.parent,&state.stat)) return false;
        if (snapshot) {
            struct stat parent;
            if (fstat(external.parent,&parent) || !not_under(state.fd,&parent)) return set_error(UNSAFE);
        }
        struct stat st;
        if (fstatat(external.parent,external.leaf,&st,AT_SYMLINK_NOFOLLOW)==0) return set_error("workspace-volume-target-exists");
        if (errno!=ENOENT) return set_error(UNSAFE);
        strcpy(generation,old); snprintf(dirname,sizeof(dirname),"g%s",generation);
        source=open_safe(vol,dirname,O_RDONLY|O_DIRECTORY);
        if (source<0 || fstat(source,&before)) return set_error(IO);
        if (snapshot && (!trusted_dir(source,true,false) || !generation_marker(source,dirname))) return set_error(CHANGED);
        char nonce[33]; if (!random_id(nonce)) return false;
        snprintf(dirname,sizeof(dirname),"t%s",nonce);
        if (mkdirat(external.parent,dirname,0700)) return set_error(IO);
        saved_export_parent=external.parent; strcpy(saved_export_tmp,dirname);
        dest=open_safe(external.parent,dirname,O_RDONLY|O_DIRECTORY);
        if (dest<0 || fstat(dest,&created_export)) return set_error(IO);
        have_export=true;
    }
    if (dest<0 || !trusted_dir(dest,true,false)) return set_error(IO);
    struct inventory inv={0};
    bool ok=copy_tree(source,source,dest,"",0,&inv);
    struct stat staged_root;
    if (ok && (fsync(dest) || fstat(dest,&staged_root) || (importing && fsync(vol)))) ok=set_error(IO);
    if (ok && stage) {
        report(workspace,generation,true);
        if (fflush(stdout)) ok=set_error(IO);
        char line[16];
        struct pollfd wait = {.fd=STDIN_FILENO,.events=POLLIN};
        if (ok && (poll(&wait,1,30000) <= 0 || read(STDIN_FILENO,line,sizeof(line)) != 8 || memcmp(line,"publish\n",8))) {
            ok=set_error("workspace-volume-stage-aborted");
        }
    }
    if (ok) ok=inventory_still(source,&before,&inv,false) && inventory_still(dest,&staged_root,&inv,true) && endpoint_still(argv[4],&external,importing,false) &&
        endpoint_still(state_path,&state,true,true);
    free_inventory(&inv);
    if (!ok) return false;
    struct stat still, dest_stat, dest_name;
    int dest_parent=importing?vol:external.parent;
    if (!directory_at(state.fd,workspace,&still) || !same(&still,&volume_stat) ||
        !directory_at(dest_parent,dirname,&dest_name) || fstat(dest,&dest_stat) || !same(&dest_stat,&dest_name)) return set_error(CHANGED);
    if (snapshot) {
        char current[33], base_name[34];
        snprintf(base_name,sizeof(base_name),"g%s",generation);
        if (!read_current(vol,current) || strcmp(current,generation) || !generation_marker(source,base_name) ||
            !directory_at(vol,base_name,&still) || !same(&still,&before)) return set_error(CHANGED);
    }
    if (importing) {
        if (!promote_generation(vol,dirname,canonical,dest)) return false;
        strcpy(saved_stage,canonical);
        if (fsync(vol)) return set_error(IO);
        if (!write_pointer(vol,generation,&committed)) return false;
    } else {
        if (!rename_no_replace(external.parent,dirname,external.leaf)) return false;
        committed=true;
        if (!sync_published(external.parent)) return false;
    }
    report(workspace,generation,false);
    return true;
}
int main(int argc, char **argv) {
    umask(0077);
    if (argc<3) { fputs("workspace-volume-invalid-command\n",stderr); return 1; }
    if (run(argc,argv)) return 0;
    if (!committed) {
        if (have_create) (void)remove_tree(saved_create_parent,saved_create_tmp,0,&created_create,false);
        if (have_stage) (void)remove_tree(saved_volume,saved_stage,0,&created_stage,false);
        if (have_export) (void)remove_tree(saved_export_parent,saved_export_tmp,0,&created_export,false);
    }
    fprintf(stderr,"%s\n",error?error:IO);
    return 1;
}
