#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/filter.h>
#include <linux/magic.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/vfs.h>
#include <unistd.h>

/* Fixed qualification program, not a loader for arbitrary images/project commands. */
#if !defined(__x86_64__) || defined(__ILP32__)
#error The fixed canary is currently qualified for Linux x86_64 only
#endif
#define CAP 4096
static int fail(const char *reason) { dprintf(2,"b2-canary:%s\n",reason); return 1; }
static int write_all(int fd, const void *buffer, size_t count) {
    const char *p=buffer;
    while (count) {
        ssize_t n=write(fd,p,count);
        if (n<0 && errno==EINTR) continue;
        if (n<=0) return -1;
        count-=(size_t)n; p+=n;
    }
    return 0;
}
static int copy(int src, int dest, size_t cap) {
    unsigned char buffer[8192];
    size_t used=0;
    for (;;) {
        ssize_t n=read(src,buffer,sizeof(buffer));
        if (n<0 && errno==EINTR) continue;
        if (n==0) return 0;
        if (n<0 || (size_t)n>cap-used || write_all(dest,buffer,(size_t)n)) return -1;
        used+=(size_t)n;
    }
}
static int limits(void) {
    const struct rlimit cpu={2,2}, mem={32u*1024u*1024u,32u*1024u*1024u}, size={65536,65536}, file={32,32}, core={0,0};
    return setrlimit(RLIMIT_CPU,&cpu) || setrlimit(RLIMIT_AS,&mem) || setrlimit(RLIMIT_FSIZE,&size) ||
        setrlimit(RLIMIT_NOFILE,&file) || setrlimit(RLIMIT_CORE,&core);
}
#define RET_ERR(nr) BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,(nr),0,1), BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_ERRNO|(EPERM & SECCOMP_RET_DATA))
static int filter(void) {
    const struct sock_filter rules[]={
        BPF_STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,arch)),
        BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,AUDIT_ARCH_X86_64,1,0), BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,nr)),
        BPF_JUMP(BPF_JMP|BPF_JSET|BPF_K,0x40000000,0,1), BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_KILL_PROCESS),
        RET_ERR(__NR_socket), RET_ERR(__NR_socketpair), RET_ERR(__NR_fork), RET_ERR(__NR_vfork), RET_ERR(__NR_clone),
        RET_ERR(__NR_clone3), RET_ERR(__NR_mount), RET_ERR(__NR_umount2), RET_ERR(__NR_unshare), RET_ERR(__NR_setns),
        RET_ERR(__NR_ptrace), RET_ERR(__NR_bpf), RET_ERR(__NR_io_uring_setup), RET_ERR(__NR_execveat),
        BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_ALLOW)
    };
    const struct sock_fprog prog={ .len=(unsigned short)(sizeof(rules)/sizeof(*rules)), .filter=(struct sock_filter *)rules };
    return prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0) || prctl(PR_SET_SECCOMP,SECCOMP_MODE_FILTER,&prog);
}
static int unprivileged_namespace_init(void) {
    if (geteuid()!=0 || getpid()!=1) return 0;
    FILE *f=fopen("/proc/self/uid_map","re");
    if (!f) return 0;
    unsigned inside, outside, count;
    int good=fscanf(f,"%u %u %u",&inside,&outside,&count)==3 && !inside && outside && count==1;
    fclose(f); return good;
}
static int inside(int argc, char **argv) {
    struct statfs root, work;
    if (argc!=5 || getpid()!=1 || getenv("B2_HOST_SENTINEL") || !environ || environ[0] ||
        fstatfs(1,&root)<0 || statfs("/",&root) || statfs("/work",&work) || root.f_type!=TMPFS_MAGIC || work.f_type!=TMPFS_MAGIC ||
        prctl(PR_GET_NO_NEW_PRIVS,0,0,0,0)!=1 || prctl(PR_GET_SECCOMP,0,0,0,0)!=2) return fail("inside-prerequisites");
    struct __user_cap_header_struct h={ .version=_LINUX_CAPABILITY_VERSION_3 };
    struct __user_cap_data_struct caps[2]={{0}};
    if (syscall(SYS_capget,&h,caps) || caps[0].effective || caps[0].permitted || caps[1].effective || caps[1].permitted) return fail("capabilities");
    for (int fd=3;fd<32;fd++) { errno=0; if (fcntl(fd,F_GETFD)>=0 || errno!=EBADF) return fail("fd"); }
    for (int i=2;i<argc;i++) {
        errno=0;
        if (open(argv[i],O_RDONLY|O_CLOEXEC)>=0 || errno!=ENOENT) return fail("host-path");
    }
    errno=0;
    if (socket(AF_INET,SOCK_STREAM,0)>=0 || errno!=EPERM) return fail("inet");
    errno=0;
    if (socket(AF_UNIX,SOCK_STREAM,0)>=0 || errno!=EPERM) return fail("ipc");
    errno=0;
    if (syscall(SYS_clone,SIGCHLD,0,0,0,0)>=0 || errno!=EPERM) return fail("process-limit");
    errno=0;
    if (open("/tool",O_WRONLY|O_CLOEXEC)>=0 || errno!=EROFS) return fail("toolchain-not-readonly");
    int fd=open("/work/input",O_RDONLY|O_CLOEXEC);
    char buf[CAP];
    int n=fd<0?-1:(int)read(fd,buf,sizeof(buf));
    static const char expected[]="trusted-stage-data";
    if (n!=(int)(sizeof(expected)-1) || memcmp(buf,expected,sizeof(expected)-1)) return fail("stage-input");
    close(fd);
    fd=open("/work/result",O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC,0600);
    if (fd<0 || write_all(fd,buf,(size_t)n) || close(fd)) return fail("stage-write");
    // Observe the actual inode quota, independent of a project syscall report.
    unsigned created=0;
    for (;;created++) {
        if (created>64) return fail("inode-quota");
        char name[32]; snprintf(name,sizeof(name),"/work/file-%u",created);
        fd=open(name,O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC,0600);
        if (fd<0) { if (errno!=ENOSPC || created==0) return fail("inode-quota"); break; }
        close(fd);
    }
    // One inode already exists; exceed tmpfs bytes without hitting per-file RLIMIT_FSIZE.
    memset(buf,0,sizeof(buf));
    fd=open("/work/result",O_WRONLY|O_CLOEXEC);
    if (fd<0) return fail("byte-quota");
    unsigned blocks=0;
    for (;;blocks++) {
        if (blocks>8) return fail("byte-quota");
        if (write_all(fd,buf,sizeof(buf))) { if (errno!=ENOSPC || blocks==0) return fail("byte-quota"); break; }
    }
    close(fd);
    return puts("b2-fixed-canary:isolated\nb2-fixed-canary:stage-bytes-verified")==EOF ? 1 : 0;
}
int main(int argc,char **argv) {
    if (argc>1 && !strcmp(argv[1],"--inside")) return inside(argc,argv);
    if (argc!=5 || !unprivileged_namespace_init()) return fail("namespace-unavailable");
    // Operator creates a dedicated empty scratch mountpoint; no workspace is mounted.
    if (*argv[1]!='/' || mount(NULL,"/",NULL,MS_REC|MS_PRIVATE,NULL) ||
        mount("tmpfs",argv[1],"tmpfs",MS_NODEV|MS_NOSUID,"size=4m,nr_inodes=32,mode=0700") || chdir(argv[1])) return fail("private-root");
    if (mkdir("work",0700) || mount("tmpfs","work","tmpfs",MS_NODEV|MS_NOSUID|MS_NOEXEC,"size=32k,nr_inodes=24,mode=0700")) return fail("private-stage");
    int src=open("/proc/self/exe",O_RDONLY|O_CLOEXEC);
    int dst=open("tool",O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC,0500);
    if (src<0 || dst<0 || copy(src,dst,2u*1024u*1024u) || close(src) || close(dst)) return fail("fixed-toolchain");
    dst=open("work/input",O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC,0600);
    if (dst<0 || copy(0,dst,CAP) || close(dst)) return fail("stage-input-limit");
    if (mount(NULL,".",NULL,MS_REMOUNT|MS_RDONLY|MS_NODEV|MS_NOSUID,"size=4m,nr_inodes=32") ||
        chroot(".") || chdir("/")) return fail("readonly-root");
    if (syscall(SYS_close_range,3u,UINT32_MAX,0) || close(0) || limits() || filter()) return fail("hardening");
    struct __user_cap_header_struct h={ .version=_LINUX_CAPABILITY_VERSION_3 };
    struct __user_cap_data_struct no_caps[2]={{0}};
    if (syscall(SYS_capset,&h,no_caps)) return fail("drop-caps");
    char *const args[]={"/tool","--inside",argv[2],argv[3],argv[4],NULL};
    char *const env[]={NULL};
    execve("/tool",args,env);
    return fail("exec-fixed-toolchain");
}
