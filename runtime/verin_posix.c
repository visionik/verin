/*
 * Verin Capability-Gated Native POSIX Layer (`runtime/verin_posix.c`)
 *
 * Security model:
 *   - NEVER linked into pure Verin LLVM binaries (zero OS/network/process symbols in ELF).
 *   - Compiled ONLY when the builder explicitly grants POSIX capabilities via
 *     `allowCapabilities` (or `--allow-cap os,fs,net,proc`).
 *   - Each capability namespace is guarded by BOTH compile-time `#ifdef VERIN_CAP_<NAME>`
 *     (link-time exclusion) AND a runtime capability bitmask (`VERIN_POSIX_CAP_MASK`).
 */
#ifdef __linux__
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#else
#define _POSIX_C_SOURCE 200809L
#if defined(__APPLE__) && !defined(_DARWIN_C_SOURCE)
#define _DARWIN_C_SOURCE 1
#endif
#endif
#include "verin_rt.h"

#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#ifdef __linux__
#include <sys/eventfd.h>
#endif

#ifdef VERIN_CAP_NET
#include <arpa/inet.h>
#include <netdb.h>
#include <poll.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/un.h>
#endif

#if defined(VERIN_CAP_PROC) || defined(VERIN_CAP_GIT) || defined(VERIN_CAP_SH)
#include <poll.h>
#include <signal.h>
#include <sys/wait.h>
#endif

#define VERIN_MASK_OS   (1u << 0)
#define VERIN_MASK_FS   (1u << 1)
#define VERIN_MASK_NET  (1u << 2)
#define VERIN_MASK_PROC (1u << 3)
#define VERIN_MASK_GIT  (1u << 4)
#define VERIN_MASK_SH   (1u << 5)

#ifndef VERIN_POSIX_CAP_MASK
#define VERIN_POSIX_CAP_MASK 0u
#endif

static int g_verin_argc = 0;
static char** g_verin_argv = NULL;

VERIN_API void verin_posix_set_args(int argc, char** argv) {
  g_verin_argc = argc;
  g_verin_argv = argv;
}

VERIN_API int64_t verin_posix_monotonic_ns(void) {
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
  return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

VERIN_API int verin_cancel_init(VerinCancelToken* tok, int64_t timeout_ms) {
  if (!tok) return -1;
  __atomic_store_n(&tok->cancelled, (uint32_t)VERIN_CANCEL_NONE, __ATOMIC_RELEASE);
  tok->wake_rd = -1;
  tok->wake_wr = -1;
  if (timeout_ms > 0) {
    int64_t now = verin_posix_monotonic_ns();
    tok->deadline_ns = now > 0 ? (now + timeout_ms * 1000000LL) : 0;
  } else {
    tok->deadline_ns = 0;
  }
#ifdef __linux__
  int efd = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
  if (efd < 0) return -1;
  tok->wake_rd = efd;
  tok->wake_wr = efd;
  return 0;
#else
  int p[2];
  if (pipe(p) != 0) return -1;
  for (int i = 0; i < 2; i++) {
    int fl = fcntl(p[i], F_GETFL, 0);
    if (fl >= 0) fcntl(p[i], F_SETFL, fl | O_NONBLOCK);
    int fdfl = fcntl(p[i], F_GETFD, 0);
    if (fdfl >= 0) fcntl(p[i], F_SETFD, fdfl | FD_CLOEXEC);
  }
  tok->wake_rd = p[0];
  tok->wake_wr = p[1];
  return 0;
#endif
}

VERIN_API void verin_cancel_trigger(VerinCancelToken* tok, uint32_t reason) {
  if (!tok) return;
  if (reason == VERIN_CANCEL_NONE) reason = VERIN_CANCEL_CANCELLED;
  uint32_t expected = (uint32_t)VERIN_CANCEL_NONE;
  if (__atomic_compare_exchange_n(&tok->cancelled, &expected, reason, false, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
    if (tok->wake_wr >= 0) {
#ifdef __linux__
      uint64_t v = 1;
      ssize_t w = write(tok->wake_wr, &v, sizeof(v));
      (void)w;
#else
      uint8_t b = 1;
      ssize_t w = write(tok->wake_wr, &b, sizeof(b));
      (void)w;
#endif
    }
  }
}

VERIN_API uint32_t verin_cancel_reason(const VerinCancelToken* tok) {
  if (!tok) return (uint32_t)VERIN_CANCEL_NONE;
  return __atomic_load_n(&tok->cancelled, __ATOMIC_ACQUIRE);
}

VERIN_API void verin_cancel_destroy(VerinCancelToken* tok) {
  if (!tok) return;
  if (tok->wake_rd >= 0) {
    int rd = tok->wake_rd;
    int wr = tok->wake_wr;
    tok->wake_rd = -1;
    tok->wake_wr = -1;
    close(rd);
    if (wr >= 0 && wr != rd) close(wr);
  }
}

#if defined(VERIN_CAP_FS) || defined(VERIN_CAP_PROC) || defined(VERIN_CAP_GIT) || defined(VERIN_CAP_SH)
static bool px_glob_match(const char* pat, const char* txt) {
  if (!pat || !txt) return false;
  const char* p = pat;
  const char* s = txt;
  const char* star_p = NULL;
  const char* star_s = NULL;
  while (*s) {
    if (*p == '*') {
      while (*p == '*') p++;
      star_p = p;
      star_s = s;
    } else if (*p == '?' || *p == *s) {
      p++;
      s++;
    } else if (star_p) {
      p = star_p;
      s = ++star_s;
    } else {
      return false;
    }
  }
  while (*p == '*') p++;
  return *p == '\0';
}
#endif

#if defined(VERIN_CAP_OS) || defined(VERIN_CAP_FS) || defined(VERIN_CAP_NET) || defined(VERIN_CAP_PROC) || defined(VERIN_CAP_GIT) || defined(VERIN_CAP_SH)
static VerinVal px_str_copy(VerinRtHeader* h, const char* s, size_t len) {
  if (!s || len == 0) return verin_str_lit(h, "", 0);
  /* Arena-copy via verin_str_builder so caller can free temporary C buffers safely */
  VerinVal sb = verin_str_builder_new(h);
  sb = verin_str_builder_push(h, sb, verin_str_lit(h, s, (uint32_t)len));
  return verin_str_builder_str(h, sb);
}
#endif

#if defined(VERIN_CAP_OS) || defined(VERIN_CAP_FS) || defined(VERIN_CAP_NET) || defined(VERIN_CAP_PROC) || defined(VERIN_CAP_GIT)
static void px_val_to_buf(VerinRtHeader* h, VerinVal v, char* out, size_t cap) {
  VerinVal sv = verin_is_str(v) ? v : verin_to_str(h, v);
  VerinStr* s = verin_as_str(sv);
  size_t n = s->len < cap - 1 ? s->len : cap - 1;
  if (n > 0) memcpy(out, s->ptr, n);
  out[n] = '\0';
}
#endif

#if defined(VERIN_CAP_FS) || defined(VERIN_CAP_PROC) || defined(VERIN_CAP_GIT) || defined(VERIN_CAP_SH)
static int px_write_all(int fd, const char* data, size_t len) {
  size_t off = 0;
  while (off < len) {
    ssize_t w = write(fd, data + off, len - off);
    if (w < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    off += (size_t)w;
  }
  return 0;
}
#endif

#ifdef VERIN_CAP_FS
static int px_mkdir_p(const char* path, mode_t mode) {
  char tmp[4096];
  size_t n = strlen(path);
  if (n == 0 || n >= sizeof(tmp)) return -1;
  memcpy(tmp, path, n + 1);
  for (char* p = tmp + 1; *p; p++) {
    if (*p == '/') {
      *p = '\0';
      if (mkdir(tmp, mode) != 0 && errno != EEXIST) return -1;
      *p = '/';
    }
  }
  if (mkdir(tmp, mode) != 0 && errno != EEXIST) return -1;
  return 0;
}

static void px_ensure_parent_dir(const char* filepath) {
  char dir[4096];
  size_t n = strlen(filepath);
  if (n == 0 || n >= sizeof(dir)) return;
  memcpy(dir, filepath, n + 1);
  char* slash = strrchr(dir, '/');
  if (slash && slash != dir) {
    *slash = '\0';
    px_mkdir_p(dir, 0700);
  }
}
#endif

#ifdef VERIN_CAP_NET
static void px_set_fd_timeout(int fd, int timeout_ms) {
  if (timeout_ms <= 0) timeout_ms = 5000;
  struct timeval tv;
  tv.tv_sec = timeout_ms / 1000;
  tv.tv_usec = (timeout_ms % 1000) * 1000;
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
}

static int px_tcp_connect(const char* host, int port, int timeout_ms) {
  char port_s[16];
  snprintf(port_s, sizeof(port_s), "%d", port);
  struct addrinfo hints, *res = NULL;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  if (getaddrinfo(host, port_s, &hints, &res) != 0 || !res) return -1;
  int fd = -1;
  for (struct addrinfo* p = res; p; p = p->ai_next) {
    fd = socket(p->ai_family, p->ai_socktype, p->ai_protocol);
    if (fd < 0) continue;
    px_set_fd_timeout(fd, timeout_ms);
    if (connect(fd, p->ai_addr, p->ai_addrlen) == 0) break;
    close(fd);
    fd = -1;
  }
  freeaddrinfo(res);
  return fd;
}

static int px_unix_connect(const char* sock_path, int timeout_ms) {
  if (!sock_path || !*sock_path) return -1;
  struct sockaddr_un addr;
  if (strlen(sock_path) >= sizeof(addr.sun_path)) return -1;
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  px_set_fd_timeout(fd, timeout_ms);
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  memcpy(addr.sun_path, sock_path, strlen(sock_path) + 1);
  if (connect(fd, (struct sockaddr*)&addr, sizeof(addr)) != 0) {
    close(fd);
    return -1;
  }
  return fd;
}

static int px_set_nonblock(int fd, bool enabled) {
  int fl = fcntl(fd, F_GETFL, 0);
  if (fl < 0) return -1;
  return fcntl(fd, F_SETFL, enabled ? (fl | O_NONBLOCK) : (fl & ~O_NONBLOCK));
}

static int px_inherit_listen_fd(void) {
  const char* lf = getenv("LISTEN_FDS");
  if (!lf || !*lf) return -1;
  int nfds = atoi(lf);
  if (nfds < 1) return -1;
  const char* lp = getenv("LISTEN_PID");
  if (lp && *lp) {
    long pid = atol(lp);
    if (pid != (long)getpid()) return -1;
  }
  int fd = 3; /* SD_LISTEN_FDS_START */
  int sock_type = 0;
  socklen_t st_len = sizeof(sock_type);
  if (getsockopt(fd, SOL_SOCKET, SO_TYPE, &sock_type, &st_len) != 0) {
    return -1;
  }
  unsetenv("LISTEN_FDS");
  unsetenv("LISTEN_PID");
  px_set_nonblock(fd, true);
  int fdfl = fcntl(fd, F_GETFD, 0);
  if (fdfl >= 0) fcntl(fd, F_SETFD, fdfl | FD_CLOEXEC);
  return fd;
}

static int px_tcp_listen(VerinRtHeader* h, const char* host, int port) {
  const VerinCapAttenuation* att = verin_rt_get_cap_attenuation(h);
  if (att) {
    if (att->net_listen_denied) return -1;
    if (att->net_listen_port > 0 && port != att->net_listen_port) return -1;
  }
  signal(SIGPIPE, SIG_IGN);
  int inherited = px_inherit_listen_fd();
  if (inherited >= 0) return inherited;
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  int yes = 1;
  setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
#ifdef SO_REUSEPORT
  setsockopt(fd, SOL_SOCKET, SO_REUSEPORT, &yes, sizeof(yes));
#endif
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_port = htons((uint16_t)port);
  if (!host || !*host || strcmp(host, "0.0.0.0") == 0) {
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
  } else if (inet_pton(AF_INET, host, &addr.sin_addr) != 1) {
    close(fd);
    return -1;
  }
  if (bind(fd, (struct sockaddr*)&addr, sizeof(addr)) != 0) {
    close(fd);
    return -1;
  }
  if (listen(fd, 128) != 0) {
    close(fd);
    return -1;
  }
  px_set_nonblock(fd, true);
  int fdfl = fcntl(fd, F_GETFD, 0);
  if (fdfl >= 0) fcntl(fd, F_SETFD, fdfl | FD_CLOEXEC);
  return fd;
}

static int px_write_all_sock(int fd, const char* data, size_t len) {
  size_t off = 0;
  while (off < len) {
#ifdef MSG_NOSIGNAL
    ssize_t w = send(fd, data + off, len - off, MSG_NOSIGNAL);
#else
    ssize_t w = write(fd, data + off, len - off);
#endif
    if (w < 0) {
      if (errno == EINTR) continue;
      if (errno == EAGAIN || errno == EWOULDBLOCK) {
        struct pollfd pfd = { fd, POLLOUT, 0 };
        if (poll(&pfd, 1, 5000) <= 0) return -1;
        continue;
      }
      return -1;
    }
    if (w == 0) return -1;
    off += (size_t)w;
  }
  return 0;
}
static VerinVal px_net_read_line(VerinRtHeader* h, int fd) {
  if (fd < 0) return verin_str_lit(h, "", 0);
  VerinVal sb = verin_str_builder_new(h);
  char chunk[1024];
  size_t cpos = 0;
  size_t total = 0;
  while (total < 65535) {
    char c;
    ssize_t r = read(fd, &c, 1);
    if (r < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (r == 0) break;
    chunk[cpos++] = c;
    total++;
    if (cpos == sizeof(chunk) || c == '\n') {
      sb = verin_str_builder_push(h, sb, verin_str_lit(h, chunk, (uint32_t)cpos));
      cpos = 0;
      if (c == '\n') break;
    }
  }
  if (cpos > 0) sb = verin_str_builder_push(h, sb, verin_str_lit(h, chunk, (uint32_t)cpos));
  return verin_str_builder_str(h, sb);
}
#endif

#if defined(VERIN_CAP_PROC) || defined(VERIN_CAP_GIT) || defined(VERIN_CAP_SH)
static int px_pipe_cloexec(int p[2]) {
#ifdef __linux__
  return pipe2(p, O_CLOEXEC);
#else
  if (pipe(p) != 0) return -1;
  for (int i = 0; i < 2; i++) {
    int fl = fcntl(p[i], F_GETFD, 0);
    if (fl >= 0) fcntl(p[i], F_SETFD, fl | FD_CLOEXEC);
  }
  return 0;
#endif
}

static void px_set_fd_nonblock(int fd) {
  if (fd < 0) return;
  int fl = fcntl(fd, F_GETFL, 0);
  if (fl >= 0) fcntl(fd, F_SETFL, fl | O_NONBLOCK);
}

static bool px_sh_cmd_allowed(const VerinCapAttenuation* att, const char* cmd) {
  if (!att || !att->has_sh_allow) return true;
  if (!cmd || !*cmd) return false;
  const char* slash = strrchr(cmd, '/');
  const char* base = slash ? slash + 1 : cmd;
  for (uint32_t i = 0; i < att->sh_allow_len; i++) {
    const char* pat = att->sh_allow[i];
    if (!pat) continue;
    if (strchr(pat, '/') != NULL) {
      if (px_glob_match(pat, cmd)) return true;
    } else {
      if (strcmp(cmd, pat) == 0 || strcmp(base, pat) == 0 || px_glob_match(pat, base)) return true;
    }
  }
  return false;
}

static void px_ring_push(char* ring, size_t cap, size_t* head, size_t* len, bool* wrapped, const char* data, size_t n) {
  if (!ring || cap == 0 || n == 0) return;
  if (n >= cap) {
    memcpy(ring, data + (n - cap), cap);
    *head = 0;
    *len = cap;
    *wrapped = true;
    return;
  }
  for (size_t i = 0; i < n; ) {
    size_t pos = (*head + *len) % cap;
    size_t avail = cap - pos;
    size_t chunk = (n - i < avail) ? (n - i) : avail;
    if (*len < cap) {
      size_t free_space = cap - *len;
      if (chunk > free_space) chunk = free_space;
      memcpy(ring + pos, data + i, chunk);
      *len += chunk;
    } else {
      size_t overwrite = chunk;
      memcpy(ring + *head, data + i, overwrite);
      *head = (*head + overwrite) % cap;
      *wrapped = true;
    }
    i += chunk;
  }
}

static VerinVal px_ring_to_str(VerinRtHeader* h, const char* ring, size_t cap, size_t head, size_t len, bool wrapped) {
  if (!ring || len == 0) return verin_str_lit(h, "", 0);
  VerinVal sb = verin_str_builder_new(h);
  if (wrapped) {
    static const char PFX[] = "[stderr truncated]\n";
    sb = verin_str_builder_push(h, sb, verin_str_lit(h, PFX, (uint32_t)(sizeof(PFX) - 1u)));
    size_t first = cap - head;
    if (first > len) first = len;
    if (first > 0) sb = verin_str_builder_push(h, sb, verin_str_lit(h, ring + head, (uint32_t)first));
    size_t second = len - first;
    if (second > 0) sb = verin_str_builder_push(h, sb, verin_str_lit(h, ring, (uint32_t)second));
  } else {
    sb = verin_str_builder_push(h, sb, verin_str_lit(h, ring, (uint32_t)len));
  }
  return verin_str_builder_str(h, sb);
}

static VerinVal px_make_err_cmd_result(VerinRtHeader* h, const char* err_msg, const char* reason) {
  VerinVal res = verin_rec_new(h);
  verin_rec_set_lit(h, res, "ok", 2, VERIN_FALSE);
  verin_rec_set_lit(h, res, "code", 4, verin_box_f64(-1));
  verin_rec_set_lit(h, res, "exitCode", 8, verin_box_f64(-1));
  verin_rec_set_lit(h, res, "stdout", 6, verin_str_lit(h, "", 0));
  verin_rec_set_lit(h, res, "stderr", 6, err_msg ? px_str_copy(h, err_msg, strlen(err_msg)) : verin_str_lit(h, "", 0));
  if (reason && *reason) {
    verin_rec_set_lit(h, res, "reason", 6, px_str_copy(h, reason, strlen(reason)));
  }
  return res;
}

static uint32_t px_resolve_u32_limit(uint32_t explicit_val, uint32_t header_val, const char* env_name, uint32_t def_val) {
  if (explicit_val > 0) return explicit_val;
  if (header_val > 0) return header_val;
  const char* ev = getenv(env_name);
  if (ev && *ev) {
    long parsed = strtol(ev, NULL, 10);
    if (parsed > 0 && parsed <= 16L * 1024L * 1024L) return (uint32_t)parsed;
  }
  return def_val;
}

static VerinVal px_exec_argv(
  VerinRtHeader* h,
  char* const* argv_exec,
  const char* stdin_ptr,
  size_t stdin_len,
  int64_t timeout_ms_arg,
  uint32_t stderr_cap_arg,
  uint32_t grace_ms_arg
) {
  const VerinCapAttenuation* att = verin_rt_get_cap_attenuation(h);
  if (att && att->has_sh_allow && !px_sh_cmd_allowed(att, argv_exec[0])) {
    return px_make_err_cmd_result(
      h,
      "Capability denied: shell command blocked by 'with { sh: sh.allow(...) }'",
      "denied"
    );
  }

  VerinCancelToken* tok = verin_rt_get_cancel(h);
  uint32_t pre_cancel = verin_cancel_reason(tok);
  if (pre_cancel != VERIN_CANCEL_NONE) {
    return px_make_err_cmd_result(
      h,
      "",
      pre_cancel == VERIN_CANCEL_TIMEOUT ? "timeout" : "cancelled"
    );
  }

  int64_t now_ns = verin_posix_monotonic_ns();
  int64_t deadline_ns = 0;
  if (timeout_ms_arg > 0 && now_ns > 0) {
    deadline_ns = now_ns + timeout_ms_arg * 1000000LL;
  }
  if (h && h->extra && h->extra->within_deadline_ns > 0) {
    if (deadline_ns <= 0 || h->extra->within_deadline_ns < deadline_ns) {
      deadline_ns = h->extra->within_deadline_ns;
    }
  }
  if (tok && tok->deadline_ns > 0) {
    if (deadline_ns <= 0 || tok->deadline_ns < deadline_ns) {
      deadline_ns = tok->deadline_ns;
    }
  }
  if (deadline_ns > 0 && now_ns >= deadline_ns) {
    return px_make_err_cmd_result(h, "", "timeout");
  }

  uint32_t err_cap = px_resolve_u32_limit(
    stderr_cap_arg,
    (h && h->extra) ? h->extra->stderr_tail_bytes : 0u,
    "VERIN_STDERR_TAIL_BYTES",
    16384u
  );
  uint32_t grace_ms = px_resolve_u32_limit(
    grace_ms_arg,
    (h && h->extra) ? h->extra->kill_grace_ms : 0u,
    "VERIN_KILL_GRACE_MS",
    2000u
  );

  char* err_ring = (char*)malloc((size_t)err_cap);
  if (!err_ring) return px_make_err_cmd_result(h, "Out of memory", NULL);
  size_t err_head = 0, err_len = 0;
  bool err_wrapped = false;

  int in_p[2] = { -1, -1 }, out_p[2] = { -1, -1 }, err_p[2] = { -1, -1 };
  if (px_pipe_cloexec(in_p) != 0 || px_pipe_cloexec(out_p) != 0 || px_pipe_cloexec(err_p) != 0) {
    if (in_p[0] >= 0) close(in_p[0]);
    if (in_p[1] >= 0) close(in_p[1]);
    if (out_p[0] >= 0) close(out_p[0]);
    if (out_p[1] >= 0) close(out_p[1]);
    if (err_p[0] >= 0) close(err_p[0]);
    if (err_p[1] >= 0) close(err_p[1]);
    free(err_ring);
    return px_make_err_cmd_result(h, "pipe() failed", NULL);
  }

  signal(SIGPIPE, SIG_IGN);
  pid_t pid = fork();
  if (pid < 0) {
    close(in_p[0]); close(in_p[1]);
    close(out_p[0]); close(out_p[1]);
    close(err_p[0]); close(err_p[1]);
    free(err_ring);
    return px_make_err_cmd_result(h, "fork() failed", NULL);
  }
  if (pid == 0) {
    /* Child enters its own process group so parent can reap child + all grandchildren */
    setpgid(0, 0);
    signal(SIGPIPE, SIG_DFL);
    dup2(in_p[0], STDIN_FILENO);
    dup2(out_p[1], STDOUT_FILENO);
    dup2(err_p[1], STDERR_FILENO);
    close(in_p[0]); close(in_p[1]);
    close(out_p[0]); close(out_p[1]);
    close(err_p[0]); close(err_p[1]);
    execvp(argv_exec[0], argv_exec);
    _exit(127);
  }
  /* Also setpgid in parent to eliminate fork/exec race */
  (void)setpgid(pid, pid);
  close(in_p[0]); close(out_p[1]); close(err_p[1]);
  if (stdin_ptr && stdin_len > 0) {
    (void)px_write_all(in_p[1], stdin_ptr, stdin_len);
  }
  close(in_p[1]);

  px_set_fd_nonblock(out_p[0]);
  px_set_fd_nonblock(err_p[0]);

  /* Cancellable monotonic poll over stdout, stderr, and optional cancel wake fd */
  VerinVal out_sb = verin_str_builder_new(h);
  struct pollfd pfds[3] = {
    { out_p[0], POLLIN, 0 },
    { err_p[0], POLLIN, 0 },
    { (tok && tok->wake_rd >= 0) ? tok->wake_rd : -1, POLLIN, 0 },
  };
  nfds_t nfds = (pfds[2].fd >= 0) ? 3u : 2u;
  int open_pipes = 2;
  size_t out_total = 0;
  const size_t max_out_cap = 16u * 1024u * 1024u;
  uint32_t stop_reason = VERIN_CANCEL_NONE;
  char tmp[4096];

  while (open_pipes > 0) {
    uint32_t cr = verin_cancel_reason(tok);
    if (cr != VERIN_CANCEL_NONE) {
      stop_reason = cr;
      break;
    }
    int poll_ms = -1;
    if (deadline_ns > 0) {
      int64_t rem_ns = deadline_ns - verin_posix_monotonic_ns();
      if (rem_ns <= 0) {
        stop_reason = VERIN_CANCEL_TIMEOUT;
        break;
      }
      int64_t ms = (rem_ns + 999999LL) / 1000000LL;
      poll_ms = (ms > 60000LL) ? 60000 : (int)ms;
    }
    int pr = poll(pfds, nfds, poll_ms);
    if (pr < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (pr == 0) continue;

    if (nfds == 3u && pfds[2].revents != 0) {
      uint32_t cr2 = verin_cancel_reason(tok);
      if (cr2 != VERIN_CANCEL_NONE) {
        stop_reason = cr2;
        break;
      }
    }

    for (int k = 0; k < 2; k++) {
      if (pfds[k].fd < 0 || pfds[k].revents == 0) continue;
      for (;;) {
        ssize_t r = read(pfds[k].fd, tmp, sizeof(tmp));
        if (r > 0) {
          if (k == 0) {
            if (out_total < max_out_cap) {
              size_t take = (size_t)r;
              if (out_total + take > max_out_cap) take = max_out_cap - out_total;
              out_sb = verin_str_builder_push(h, out_sb, verin_str_lit(h, tmp, (uint32_t)take));
              out_total += take;
            }
          } else {
            px_ring_push(err_ring, (size_t)err_cap, &err_head, &err_len, &err_wrapped, tmp, (size_t)r);
          }
        } else if (r == 0) {
          close(pfds[k].fd);
          pfds[k].fd = -1;
          open_pipes--;
          break;
        } else {
          if (errno == EINTR) continue;
          if (errno == EAGAIN || errno == EWOULDBLOCK) break;
          close(pfds[k].fd);
          pfds[k].fd = -1;
          open_pipes--;
          break;
        }
      }
    }
  }

  int status = 0;
  bool reaped = false;
  if (stop_reason != VERIN_CANCEL_NONE) {
    /* Send SIGTERM to entire process group (-pid), wait up to grace_ms, then SIGKILL */
    (void)kill(-pid, SIGTERM);
    int64_t grace_end_ns = verin_posix_monotonic_ns() + (int64_t)grace_ms * 1000000LL;
    for (;;) {
      if (!reaped) {
        pid_t wp = waitpid(pid, &status, WNOHANG);
        if (wp == pid) reaped = true;
        else if (wp < 0 && errno == ECHILD) reaped = true;
      }
      /* Drain any trailing stdout/stderr during grace period */
      for (int k = 0; k < 2; k++) {
        if (pfds[k].fd < 0) continue;
        ssize_t r = read(pfds[k].fd, tmp, sizeof(tmp));
        if (r > 0) {
          if (k == 0 && out_total < max_out_cap) {
            size_t take = (size_t)r;
            if (out_total + take > max_out_cap) take = max_out_cap - out_total;
            out_sb = verin_str_builder_push(h, out_sb, verin_str_lit(h, tmp, (uint32_t)take));
            out_total += take;
          } else if (k == 1) {
            px_ring_push(err_ring, (size_t)err_cap, &err_head, &err_len, &err_wrapped, tmp, (size_t)r);
          }
        } else if (r == 0 || (r < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)) {
          close(pfds[k].fd);
          pfds[k].fd = -1;
        }
      }
      bool pgrp_gone = (kill(-pid, 0) != 0 && errno == ESRCH);
      if (reaped && pgrp_gone) break;
      int64_t rem_ns = grace_end_ns - verin_posix_monotonic_ns();
      if (rem_ns <= 0) break;
      int wait_ms = (int)((rem_ns + 999999LL) / 1000000LL);
      if (wait_ms > 10) wait_ms = 10;
      struct pollfd gp[2] = {
        { pfds[0].fd, POLLIN, 0 },
        { pfds[1].fd, POLLIN, 0 },
      };
      (void)poll(gp, 2, wait_ms);
    }
    if (!(reaped && kill(-pid, 0) != 0 && errno == ESRCH)) {
      (void)kill(-pid, SIGKILL);
    }
    if (pfds[0].fd >= 0) { close(pfds[0].fd); pfds[0].fd = -1; }
    if (pfds[1].fd >= 0) { close(pfds[1].fd); pfds[1].fd = -1; }
    if (!reaped) {
      while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    }
  } else {
    if (pfds[0].fd >= 0) close(pfds[0].fd);
    if (pfds[1].fd >= 0) close(pfds[1].fd);
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
  }

  int code = -1;
  if (stop_reason == VERIN_CANCEL_NONE) {
    if (WIFEXITED(status)) code = WEXITSTATUS(status);
    else if (WIFSIGNALED(status)) code = 128 + WTERMSIG(status);
    else code = 1;
  }

  VerinVal stderr_val = px_ring_to_str(h, err_ring, (size_t)err_cap, err_head, err_len, err_wrapped);
  free(err_ring);

  VerinVal res = verin_rec_new(h);
  verin_rec_set_lit(h, res, "ok", 2, (stop_reason == VERIN_CANCEL_NONE && code == 0) ? VERIN_TRUE : VERIN_FALSE);
  verin_rec_set_lit(h, res, "code", 4, verin_box_f64((double)code));
  verin_rec_set_lit(h, res, "exitCode", 8, verin_box_f64((double)code));
  verin_rec_set_lit(h, res, "stdout", 6, verin_str_builder_str(h, out_sb));
  verin_rec_set_lit(h, res, "stderr", 6, stderr_val);
  if (stop_reason == VERIN_CANCEL_TIMEOUT) {
    verin_rec_set_lit(h, res, "reason", 6, verin_str_lit(h, "timeout", 7));
  } else if (stop_reason == VERIN_CANCEL_CANCELLED) {
    verin_rec_set_lit(h, res, "reason", 6, verin_str_lit(h, "cancelled", 9));
  }
  return res;
}
#endif

VERIN_API VerinVal verin_posix_cap_call(
  VerinRtHeader* h,
  const char* ns,
  uint32_t ns_len,
  const char* fn,
  uint32_t fn_len,
  VerinVal args_list
) {
  int32_t n = verin_iter_len(args_list);
  VerinVal a0 = n > 0 ? verin_iter_get(args_list, 0) : VERIN_NULL;
  VerinVal a1 = n > 1 ? verin_iter_get(args_list, 1) : VERIN_NULL;
  VerinVal a2 = n > 2 ? verin_iter_get(args_list, 2) : VERIN_NULL;
  VerinVal a3 = n > 3 ? verin_iter_get(args_list, 3) : VERIN_NULL;

#ifdef VERIN_CAP_OS
  if ((VERIN_POSIX_CAP_MASK & VERIN_MASK_OS) && ns_len == 2 && memcmp(ns, "os", 2) == 0) {
    if (fn_len == 4 && memcmp(fn, "args", 4) == 0) {
      VerinVal list = verin_list_new(h);
      for (int i = 1; i < g_verin_argc; i++) {
        list = verin_list_push(h, list, px_str_copy(h, g_verin_argv[i], strlen(g_verin_argv[i])));
      }
      return list;
    }
    if (fn_len == 3 && memcmp(fn, "exe", 3) == 0) {
      char buf[4096];
      ssize_t rl = readlink("/proc/self/exe", buf, sizeof(buf) - 1);
      if (rl > 0) {
        buf[rl] = '\0';
        return px_str_copy(h, buf, (size_t)rl);
      }
      const char* a = (g_verin_argc > 0 && g_verin_argv && g_verin_argv[0]) ? g_verin_argv[0] : "verin-app";
      return px_str_copy(h, a, strlen(a));
    }
    if (fn_len == 3 && memcmp(fn, "env", 3) == 0) {
      char key[256];
      px_val_to_buf(h, a0, key, sizeof(key));
      const char* val = getenv(key);
      return val ? px_str_copy(h, val, strlen(val)) : verin_str_lit(h, "", 0);
    }
    if (fn_len == 3 && memcmp(fn, "cwd", 3) == 0) {
      char cwd[4096];
      if (!getcwd(cwd, sizeof(cwd))) snprintf(cwd, sizeof(cwd), ".");
      return px_str_copy(h, cwd, strlen(cwd));
    }
    if (fn_len == 8 && memcmp(fn, "hostname", 8) == 0) {
      char host[256];
      if (gethostname(host, sizeof(host) - 1) != 0) snprintf(host, sizeof(host), "local");
      host[sizeof(host) - 1] = '\0';
      return px_str_copy(h, host, strlen(host));
    }
    if (fn_len == 5 && memcmp(fn, "stdin", 5) == 0) {
      if (isatty(STDIN_FILENO)) return verin_str_lit(h, "", 0);
      VerinVal sb = verin_str_builder_new(h);
      char buf[4096];
      ssize_t r;
      size_t total = 0;
      while (total < 4u * 1024u * 1024u) {
        r = read(STDIN_FILENO, buf, sizeof(buf));
        if (r < 0) { if (errno == EINTR) continue; break; }
        if (r == 0) break;
        sb = verin_str_builder_push(h, sb, verin_str_lit(h, buf, (uint32_t)r));
        total += (size_t)r;
      }
      return verin_str_builder_str(h, sb);
    }
    if (fn_len == 6 && memcmp(fn, "stdout", 6) == 0) {
      VerinVal sv = verin_is_str(a0) ? a0 : verin_to_str(h, a0);
      VerinStr* s = verin_as_str(sv);
      if (s->len > 0) fwrite(s->ptr, 1, s->len, stdout);
      fflush(stdout);
      return VERIN_TRUE;
    }
    if (fn_len == 6 && memcmp(fn, "stderr", 6) == 0) {
      VerinVal sv = verin_is_str(a0) ? a0 : verin_to_str(h, a0);
      VerinStr* s = verin_as_str(sv);
      if (s->len > 0) fwrite(s->ptr, 1, s->len, stderr);
      fflush(stderr);
      return VERIN_TRUE;
    }
    if (fn_len == 3 && memcmp(fn, "pid", 3) == 0) {
      return verin_box_f64((double)getpid());
    }
    if (fn_len == 8 && memcmp(fn, "rssBytes", 8) == 0) {
      double rss = 0.0;
#ifdef __linux__
      FILE* sf = fopen("/proc/self/statm", "r");
      if (sf) {
        unsigned long sz_pages = 0, res_pages = 0;
        if (fscanf(sf, "%lu %lu", &sz_pages, &res_pages) == 2) {
          long ps = sysconf(_SC_PAGESIZE);
          if (ps > 0) rss = (double)res_pages * (double)ps;
        }
        fclose(sf);
      }
#endif
      return verin_box_f64(rss);
    }
    if (fn_len == 7 && memcmp(fn, "randHex", 7) == 0) {
      int32_t nb = n > 0 ? verin_unbox_i32(a0) : 6;
      if (nb < 1) nb = 1;
      if (nb > 32) nb = 32;
      unsigned char raw[32];
      int fd = open("/dev/urandom", O_RDONLY);
      ssize_t r = fd >= 0 ? read(fd, raw, (size_t)nb) : -1;
      if (fd >= 0) close(fd);
      if (r != (ssize_t)nb) {
        struct timeval tv;
        gettimeofday(&tv, NULL);
        unsigned int seed = (unsigned int)(tv.tv_sec ^ tv.tv_usec ^ getpid());
        for (int i = 0; i < nb; i++) raw[i] = (unsigned char)(rand_r(&seed) & 0xff);
      }
      static const char HEX[] = "0123456789abcdef";
      char out[65];
      for (int i = 0; i < nb; i++) {
        out[i * 2] = HEX[(raw[i] >> 4) & 0xf];
        out[i * 2 + 1] = HEX[raw[i] & 0xf];
      }
      out[nb * 2] = '\0';
      return px_str_copy(h, out, (size_t)(nb * 2));
    }
  }
#endif

#ifdef VERIN_CAP_FS
  if ((VERIN_POSIX_CAP_MASK & VERIN_MASK_FS) && ns_len == 2 && memcmp(ns, "fs", 2) == 0) {
    char path[4096];
    px_val_to_buf(h, a0, path, sizeof(path));
    const VerinCapAttenuation* fs_att = verin_rt_get_cap_attenuation(h);
    bool is_write_op = (fn_len == 5 && memcmp(fn, "write", 5) == 0) ||
                       (fn_len == 11 && memcmp(fn, "writeAtomic", 11) == 0) ||
                       (fn_len == 6 && memcmp(fn, "append", 6) == 0) ||
                       (fn_len == 6 && memcmp(fn, "mkdirp", 6) == 0) ||
                       (fn_len == 5 && memcmp(fn, "chmod", 5) == 0);
    if (fs_att) {
      if (is_write_op && fs_att->has_fs_readonly) {
        bool blocked = (fs_att->fs_readonly_len == 0);
        for (uint32_t i = 0; !blocked && i < fs_att->fs_readonly_len; i++) {
          if (px_glob_match(fs_att->fs_readonly[i], path)) blocked = true;
        }
        if (blocked) {
          if ((fn_len == 5 && memcmp(fn, "write", 5) == 0) ||
              (fn_len == 11 && memcmp(fn, "writeAtomic", 11) == 0)) {
            VerinVal r = verin_rec_new(h);
            verin_rec_set_lit(h, r, "ok", 2, VERIN_FALSE);
            verin_rec_set_lit(h, r, "path", 4, a0);
            verin_rec_set_lit(h, r, "error", 5, verin_str_lit(h, "Capability denied: fs.readonly", 30));
            return r;
          }
          return VERIN_FALSE;
        }
      }
      if (fs_att->has_fs_allow) {
        bool ok_allow = false;
        for (uint32_t i = 0; i < fs_att->fs_allow_len; i++) {
          if (px_glob_match(fs_att->fs_allow[i], path)) { ok_allow = true; break; }
        }
        if (!ok_allow) {
          if (fn_len == 4 && memcmp(fn, "read", 4) == 0) return VERIN_NULL;
          if ((fn_len == 5 && memcmp(fn, "write", 5) == 0) ||
              (fn_len == 11 && memcmp(fn, "writeAtomic", 11) == 0)) {
            VerinVal r = verin_rec_new(h);
            verin_rec_set_lit(h, r, "ok", 2, VERIN_FALSE);
            verin_rec_set_lit(h, r, "path", 4, a0);
            verin_rec_set_lit(h, r, "error", 5, verin_str_lit(h, "Capability denied: fs.allow", 27));
            return r;
          }
          return VERIN_FALSE;
        }
      }
    }
    if (fn_len == 6 && memcmp(fn, "exists", 6) == 0) {
      struct stat st;
      return stat(path, &st) == 0 ? VERIN_TRUE : VERIN_FALSE;
    }
    if (fn_len == 5 && memcmp(fn, "isDir", 5) == 0) {
      struct stat st;
      return (stat(path, &st) == 0 && S_ISDIR(st.st_mode)) ? VERIN_TRUE : VERIN_FALSE;
    }
    if (fn_len == 6 && memcmp(fn, "mkdirp", 6) == 0) {
      int32_t mode = n > 1 ? verin_unbox_i32(a1) : 0700;
      return px_mkdir_p(path, (mode_t)mode) == 0 ? VERIN_TRUE : VERIN_FALSE;
    }
    if (fn_len == 5 && memcmp(fn, "chmod", 5) == 0) {
      int32_t mode = n > 1 ? verin_unbox_i32(a1) : 0600;
      return chmod(path, (mode_t)mode) == 0 ? VERIN_TRUE : VERIN_FALSE;
    }
    if (fn_len == 4 && memcmp(fn, "read", 4) == 0) {
      FILE* f = fopen(path, "rb");
      if (!f) return VERIN_NULL;
      fseek(f, 0, SEEK_END);
      long sz = ftell(f);
      fseek(f, 0, SEEK_SET);
      if (sz < 0 || sz > 16L * 1024L * 1024L) { fclose(f); return VERIN_NULL; }
      char* buf = (char*)malloc((size_t)sz + 1u);
      if (!buf) { fclose(f); return VERIN_NULL; }
      size_t rd = sz > 0 ? fread(buf, 1, (size_t)sz, f) : 0;
      fclose(f);
      buf[rd] = '\0';
      VerinVal txt = px_str_copy(h, buf, rd);
      free(buf);
      VerinVal r = verin_rec_new(h);
      verin_rec_set_lit(h, r, "path", 4, a0);
      verin_rec_set_lit(h, r, "text", 4, txt);
      verin_rec_set_lit(h, r, "bytes", 5, verin_box_f64((double)rd));
      return r;
    }
    if (fn_len == 5 && memcmp(fn, "write", 5) == 0) {
      const uint8_t* wptr = NULL;
      size_t wlen = 0;
      if (verin_is_tbuf_v(a1)) {
        VerinTypedBuf* tb = verin_as_tbuf(a1);
        wptr = tb ? tb->data : NULL;
        wlen = tb ? (size_t)tb->len * (size_t)tb->elem_size : 0;
      } else {
        VerinVal sv = verin_is_str(a1) ? a1 : verin_to_str(h, a1);
        VerinStr* body = verin_as_str(sv);
        wptr = body ? (const uint8_t*)body->ptr : NULL;
        wlen = body ? body->len : 0;
      }
      int32_t mode = n > 2 ? verin_unbox_i32(a2) : 0;
      px_ensure_parent_dir(path);
      int fd = open(path, O_CREAT | O_TRUNC | O_WRONLY, mode > 0 ? (mode_t)mode : 0600);
      VerinVal r = verin_rec_new(h);
      if (fd < 0) {
        verin_rec_set_lit(h, r, "ok", 2, VERIN_FALSE);
        verin_rec_set_lit(h, r, "path", 4, a0);
        return r;
      }
      bool w_ok = (wlen == 0 || (wptr != NULL && px_write_all(fd, (const char*)wptr, wlen) == 0));
      close(fd);
      if (w_ok && mode > 0) chmod(path, (mode_t)mode);
      verin_rec_set_lit(h, r, "ok", 2, w_ok ? VERIN_TRUE : VERIN_FALSE);
      verin_rec_set_lit(h, r, "path", 4, a0);
      return r;
    }
    if (fn_len == 11 && memcmp(fn, "writeAtomic", 11) == 0) {
      VerinVal sv = verin_is_str(a1) ? a1 : verin_to_str(h, a1);
      VerinStr* body = verin_as_str(sv);
      int32_t mode = n > 2 ? verin_unbox_i32(a2) : 0600;
      px_ensure_parent_dir(path);
      char tmp_path[4200];
      snprintf(tmp_path, sizeof(tmp_path), "%s.tmp.%ld", path, (long)getpid());
      int fd = open(tmp_path, O_CREAT | O_TRUNC | O_WRONLY, mode > 0 ? (mode_t)mode : 0600);
      VerinVal r = verin_rec_new(h);
      if (fd < 0) {
        verin_rec_set_lit(h, r, "ok", 2, VERIN_FALSE);
        verin_rec_set_lit(h, r, "path", 4, a0);
        return r;
      }
      bool w_ok = px_write_all(fd, body->ptr, body->len) == 0 && fsync(fd) == 0;
      close(fd);
      if (w_ok && mode > 0) chmod(tmp_path, (mode_t)mode);
      if (w_ok) w_ok = (rename(tmp_path, path) == 0);
      if (!w_ok) unlink(tmp_path);
      verin_rec_set_lit(h, r, "ok", 2, w_ok ? VERIN_TRUE : VERIN_FALSE);
      verin_rec_set_lit(h, r, "path", 4, a0);
      return r;
    }
    if (fn_len == 6 && memcmp(fn, "append", 6) == 0) {
      VerinVal sv = verin_is_str(a1) ? a1 : verin_to_str(h, a1);
      VerinStr* body = verin_as_str(sv);
      int32_t mode = n > 2 ? verin_unbox_i32(a2) : 0600;
      px_ensure_parent_dir(path);
      int fd = open(path, O_APPEND | O_CREAT | O_WRONLY, (mode_t)mode);
      if (fd < 0) return VERIN_FALSE;
      bool w_ok = px_write_all(fd, body->ptr, body->len) == 0;
      close(fd);
      return w_ok ? VERIN_TRUE : VERIN_FALSE;
    }
  }
#endif

#ifdef VERIN_CAP_NET
  if ((VERIN_POSIX_CAP_MASK & VERIN_MASK_NET) && ns_len == 3 && memcmp(ns, "net", 3) == 0) {
    if (fn_len == 10 && memcmp(fn, "tcpConnect", 10) == 0) {
      char host[512];
      px_val_to_buf(h, a0, host, sizeof(host));
      int port = verin_unbox_i32(a1);
      int timeout_ms = n > 2 ? verin_unbox_i32(a2) : 5000;
      return verin_box_f64((double)px_tcp_connect(host, port, timeout_ms));
    }
    if (fn_len == 11 && memcmp(fn, "unixConnect", 11) == 0) {
      char sp[1024];
      px_val_to_buf(h, a0, sp, sizeof(sp));
      int timeout_ms = n > 1 ? verin_unbox_i32(a1) : 5000;
      return verin_box_f64((double)px_unix_connect(sp, timeout_ms));
    }
    if (fn_len == 5 && memcmp(fn, "write", 5) == 0) {
      int fd = verin_unbox_i32(a0);
      if (fd < 0) return VERIN_FALSE;
      VerinVal sv = verin_is_str(a1) ? a1 : verin_to_str(h, a1);
      VerinStr* s = verin_as_str(sv);
      return px_write_all_sock(fd, s->ptr, s->len) == 0 ? VERIN_TRUE : VERIN_FALSE;
    }
    if (fn_len == 8 && memcmp(fn, "readLine", 8) == 0) {
      return px_net_read_line(h, verin_unbox_i32(a0));
    }
    if (fn_len == 9 && memcmp(fn, "readExact", 9) == 0) {
      int fd = verin_unbox_i32(a0);
      int32_t want = verin_unbox_i32(a1);
      if (fd < 0 || want <= 0 || want > 4 * 1024 * 1024) return verin_str_lit(h, "", 0);
      char* buf = (char*)malloc((size_t)want + 1u);
      if (!buf) return verin_str_lit(h, "", 0);
      size_t off = 0;
      bool ok = true;
      while (off < (size_t)want) {
        ssize_t r = read(fd, buf + off, (size_t)want - off);
        if (r <= 0) {
          if (r < 0 && errno == EINTR) continue;
          ok = false;
          break;
        }
        off += (size_t)r;
      }
      VerinVal res = ok ? px_str_copy(h, buf, (size_t)want) : verin_str_lit(h, "", 0);
      free(buf);
      return res;
    }
    if (fn_len == 7 && memcmp(fn, "readAll", 7) == 0) {
      int fd = verin_unbox_i32(a0);
      if (fd < 0) return verin_str_lit(h, "", 0);
      VerinVal sb = verin_str_builder_new(h);
      char buf[4096];
      ssize_t r;
      size_t total = 0;
      while (total < 4u * 1024u * 1024u) {
        r = read(fd, buf, sizeof(buf));
        if (r < 0) { if (errno == EINTR) continue; break; }
        if (r == 0) break;
        sb = verin_str_builder_push(h, sb, verin_str_lit(h, buf, (uint32_t)r));
        total += (size_t)r;
      }
      return verin_str_builder_str(h, sb);
    }
    if (fn_len == 5 && memcmp(fn, "close", 5) == 0) {
      int fd = verin_unbox_i32(a0);
      if (fd >= 0) close(fd);
      return VERIN_TRUE;
    }
    if (fn_len == 6 && memcmp(fn, "listen", 6) == 0) {
      char host[256];
      px_val_to_buf(h, a0, host, sizeof(host));
      int port = verin_unbox_i32(a1);
      return verin_box_f64((double)px_tcp_listen(h, host, port));
    }
    if (fn_len == 4 && memcmp(fn, "port", 4) == 0) {
      int fd = verin_unbox_i32(a0);
      if (fd < 0) return verin_box_f64(-1);
      struct sockaddr_in sa;
      memset(&sa, 0, sizeof(sa));
      socklen_t slen = sizeof(sa);
      if (getsockname(fd, (struct sockaddr*)&sa, &slen) != 0) return verin_box_f64(-1);
      return verin_box_f64((double)ntohs(sa.sin_port));
    }
    if (fn_len == 6 && memcmp(fn, "accept", 6) == 0) {
      int lfd = verin_unbox_i32(a0);
      if (lfd < 0) return verin_box_f64(-1);
      int cfd = accept(lfd, NULL, NULL);
      if (cfd >= 0) px_set_nonblock(cfd, true);
      return verin_box_f64((double)cfd);
    }
    if (fn_len == 14 && memcmp(fn, "setNonBlocking", 14) == 0) {
      int fd = verin_unbox_i32(a0);
      bool en = verin_is_truthy(a1) != 0;
      return (fd >= 0 && px_set_nonblock(fd, en) == 0) ? VERIN_TRUE : VERIN_FALSE;
    }
    if (fn_len == 4 && memcmp(fn, "poll", 4) == 0) {
      VerinVal out = verin_list_new(h);
      if (!verin_is_list_v(a0)) return out;
      int32_t nfds = verin_iter_len(a0);
      int timeout_ms = n > 1 ? verin_unbox_i32(a1) : 100;
      VerinCancelToken* tok = verin_rt_get_cancel(h);
      if (verin_cancel_reason(tok) != VERIN_CANCEL_NONE) return out;
      if (nfds > 1023) nfds = 1023;
      struct pollfd pfds[1024];
      for (int32_t i = 0; i < nfds; i++) {
        pfds[i].fd = verin_unbox_i32(verin_iter_get(a0, i));
        pfds[i].events = POLLIN;
        pfds[i].revents = 0;
      }
      nfds_t total_fds = (nfds_t)nfds;
      if (tok && tok->wake_rd >= 0) {
        pfds[total_fds].fd = tok->wake_rd;
        pfds[total_fds].events = POLLIN;
        pfds[total_fds].revents = 0;
        total_fds++;
      }
      if (total_fds == 0) {
        if (timeout_ms > 0) poll(NULL, 0, timeout_ms);
        return out;
      }
      int pr = poll(pfds, total_fds, timeout_ms);
      if (pr <= 0) return out;
      for (int32_t i = 0; i < nfds; i++) {
        if (pfds[i].revents != 0) {
          VerinVal item = verin_rec_new(h);
          verin_rec_set_lit(h, item, "fd", 2, verin_box_f64((double)pfds[i].fd));
          verin_rec_set_lit(h, item, "readable", 8, (pfds[i].revents & POLLIN) ? VERIN_TRUE : VERIN_FALSE);
          verin_rec_set_lit(h, item, "hup", 3, (pfds[i].revents & (POLLHUP | POLLERR | POLLNVAL)) ? VERIN_TRUE : VERIN_FALSE);
          out = verin_list_push(h, out, item);
        }
      }
      return out;
    }
    if (fn_len == 9 && memcmp(fn, "readBytes", 9) == 0) {
      int fd = verin_unbox_i32(a0);
      int32_t max_b = n > 1 ? verin_unbox_i32(a1) : 65536;
      if (fd < 0) return VERIN_NULL;
      if (max_b < 1) max_b = 1;
      if (max_b > 262144) max_b = 262144;
      uint8_t* tmp = (uint8_t*)malloc((size_t)max_b);
      if (!tmp) return VERIN_NULL;
      ssize_t r = read(fd, tmp, (size_t)max_b);
      if (r < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) {
        free(tmp);
        return verin_tbuf_new(h, VERIN_ELEM_U8, 0, 0, 0, VERIN_NULL);
      }
      if (r <= 0) {
        free(tmp);
        return VERIN_NULL;
      }
      VerinVal tbv = verin_tbuf_new(h, VERIN_ELEM_U8, (int32_t)r, (int32_t)r, 0, VERIN_NULL);
      VerinTypedBuf* tb = verin_as_tbuf(tbv);
      memcpy(tb->data, tmp, (size_t)r);
      free(tmp);
      return tbv;
    }
    if (fn_len == 10 && memcmp(fn, "writeBytes", 10) == 0) {
      int fd = verin_unbox_i32(a0);
      if (fd < 0) return VERIN_FALSE;
      if (verin_is_tbuf_v(a1)) {
        VerinTypedBuf* tb = verin_as_tbuf(a1);
        return px_write_all_sock(fd, (const char*)tb->data, (size_t)tb->len * tb->elem_size) == 0 ? VERIN_TRUE : VERIN_FALSE;
      }
      VerinVal sv = verin_is_str(a1) ? a1 : verin_to_str(h, a1);
      VerinStr* s = verin_as_str(sv);
      return px_write_all_sock(fd, s->ptr, s->len) == 0 ? VERIN_TRUE : VERIN_FALSE;
    }
  }
#endif

#ifdef VERIN_CAP_PROC
  if ((VERIN_POSIX_CAP_MASK & VERIN_MASK_PROC) && ns_len == 4 && memcmp(ns, "proc", 4) == 0) {
    if (fn_len == 4 && memcmp(fn, "exec", 4) == 0) {
      char bin[4096];
      px_val_to_buf(h, a0, bin, sizeof(bin));
      int32_t argc_extra = verin_is_list_v(a1) ? verin_iter_len(a1) : 0;
      if (argc_extra > 62) argc_extra = 62;
      char* argv_exec[64];
      argv_exec[0] = bin;
      int32_t alloc_args = 0;
      bool alloc_ok = true;
      for (int32_t i = 0; i < argc_extra; i++) {
        VerinVal item = verin_iter_get(a1, i);
        VerinVal sv = verin_is_str(item) ? item : verin_to_str(h, item);
        VerinStr* s = verin_as_str(sv);
        char* cp = (char*)malloc(s->len + 1u);
        if (!cp) { alloc_ok = false; break; }
        if (s->len > 0) memcpy(cp, s->ptr, s->len);
        cp[s->len] = '\0';
        argv_exec[i + 1] = cp;
        alloc_args++;
      }
      argv_exec[alloc_args + 1] = NULL;

      if (!alloc_ok) {
        for (int32_t i = 0; i < alloc_args; i++) free(argv_exec[i + 1]);
        return px_make_err_cmd_result(h, "Out of memory", NULL);
      }
      const char* stdin_ptr = NULL;
      size_t stdin_len = 0;
      VerinVal opts_rec = VERIN_NULL;
      if (n > 2 && !verin_is_null(a2)) {
        if (verin_is_record(a2)) {
          opts_rec = a2;
        } else {
          VerinVal sv = verin_is_str(a2) ? a2 : verin_to_str(h, a2);
          VerinStr* s = verin_as_str(sv);
          stdin_ptr = s->ptr;
          stdin_len = s->len;
        }
      }
      if (n > 3 && verin_is_record(a3)) {
        opts_rec = a3;
      }
      int64_t timeout_ms = 0;
      uint32_t stderr_cap = 0;
      uint32_t grace_ms = 0;
      if (verin_is_record(opts_rec)) {
        VerinVal tv = verin_get_prop_lit(h, opts_rec, "timeout", 7);
        if (verin_is_null(tv)) tv = verin_get_prop_lit(h, opts_rec, "timeoutMs", 9);
        if (!verin_is_null(tv)) {
          double d = verin_unbox_f64(tv);
          if (d > 0.0) timeout_ms = (int64_t)d;
        }
        VerinVal sv = verin_get_prop_lit(h, opts_rec, "stderrTail", 10);
        if (verin_is_null(sv)) sv = verin_get_prop_lit(h, opts_rec, "stderrTailBytes", 15);
        if (!verin_is_null(sv)) {
          int32_t v = verin_unbox_i32(sv);
          if (v > 0) stderr_cap = (uint32_t)v;
        }
        VerinVal gv = verin_get_prop_lit(h, opts_rec, "graceMs", 7);
        if (verin_is_null(gv)) gv = verin_get_prop_lit(h, opts_rec, "killGraceMs", 11);
        if (!verin_is_null(gv)) {
          int32_t v = verin_unbox_i32(gv);
          if (v > 0) grace_ms = (uint32_t)v;
        }
      }
      VerinVal res = px_exec_argv(h, argv_exec, stdin_ptr, stdin_len, timeout_ms, stderr_cap, grace_ms);
      for (int32_t i = 0; i < alloc_args; i++) free(argv_exec[i + 1]);
      return res;
    }
  }
#endif

#ifdef VERIN_CAP_SH
  if ((VERIN_POSIX_CAP_MASK & VERIN_MASK_SH) && ns_len == 2 && memcmp(ns, "sh", 2) == 0) {
    if (fn_len == 4 && memcmp(fn, "exec", 4) == 0) {
      if (!verin_is_list_v(a0)) return px_make_err_cmd_result(h, "Empty shell command", NULL);
      int32_t raw_len = verin_iter_len(a0);
      char* argv_exec[65];
      int32_t argc_out = 0;
      bool alloc_ok = true;
      for (int32_t i = 0; i < raw_len && argc_out < 64 && alloc_ok; i++) {
        VerinVal item = verin_iter_get(a0, i);
        if (verin_is_list_v(item)) {
          int32_t sub_len = verin_iter_len(item);
          for (int32_t j = 0; j < sub_len && argc_out < 64; j++) {
            VerinVal sub = verin_iter_get(item, j);
            VerinVal sv = verin_is_str(sub) ? sub : verin_to_str(h, sub);
            VerinStr* s = verin_as_str(sv);
            char* cp = (char*)malloc(s->len + 1u);
            if (!cp) { alloc_ok = false; break; }
            if (s->len > 0) memcpy(cp, s->ptr, s->len);
            cp[s->len] = '\0';
            argv_exec[argc_out++] = cp;
          }
        } else {
          VerinVal sv = verin_is_str(item) ? item : verin_to_str(h, item);
          VerinStr* s = verin_as_str(sv);
          char* cp = (char*)malloc(s->len + 1u);
          if (!cp) { alloc_ok = false; break; }
          if (s->len > 0) memcpy(cp, s->ptr, s->len);
          cp[s->len] = '\0';
          argv_exec[argc_out++] = cp;
        }
      }
      argv_exec[argc_out] = NULL;
      if (!alloc_ok || argc_out == 0) {
        for (int32_t i = 0; i < argc_out; i++) free(argv_exec[i]);
        return px_make_err_cmd_result(h, argc_out == 0 ? "Empty shell command" : "Out of memory", NULL);
      }
      const char* stdin_ptr = NULL;
      size_t stdin_len = 0;
      if (n > 1 && !verin_is_null(a1)) {
        VerinVal sv = verin_is_str(a1) ? a1 : verin_to_str(h, a1);
        VerinStr* s = verin_as_str(sv);
        stdin_ptr = s->ptr;
        stdin_len = s->len;
      }
      VerinVal res = px_exec_argv(h, argv_exec, stdin_ptr, stdin_len, 0, 0, 0);
      for (int32_t i = 0; i < argc_out; i++) free(argv_exec[i]);
      return res;
    }
  }
#endif

#ifdef VERIN_CAP_GIT
  if ((VERIN_POSIX_CAP_MASK & VERIN_MASK_GIT) && ns_len == 3 && memcmp(ns, "git", 3) == 0) {
    if (fn_len == 4 && memcmp(fn, "diff", 4) == 0) {
      char r0[512], r1[512];
      char* argv_git[5];
      argv_git[0] = (char*)"git";
      argv_git[1] = (char*)"diff";
      if (n >= 2 && !verin_is_null(a0) && !verin_is_null(a1)) {
        px_val_to_buf(h, a0, r0, sizeof(r0));
        px_val_to_buf(h, a1, r1, sizeof(r1));
        argv_git[2] = r0;
        argv_git[3] = r1;
        argv_git[4] = NULL;
      } else if (n >= 1 && !verin_is_null(a0)) {
        px_val_to_buf(h, a0, r0, sizeof(r0));
        argv_git[2] = r0;
        argv_git[3] = NULL;
      } else {
        argv_git[2] = NULL;
      }
      VerinVal r = px_exec_argv(h, argv_git, NULL, 0, 0, 0, 0);
      return verin_get_prop_lit(h, r, "stdout", 6);
    }
    if (fn_len == 6 && memcmp(fn, "branch", 6) == 0) {
      char* argv_git[5] = { (char*)"git", (char*)"rev-parse", (char*)"--abbrev-ref", (char*)"HEAD", NULL };
      VerinVal r = px_exec_argv(h, argv_git, NULL, 0, 0, 0, 0);
      return verin_str_trim(h, verin_get_prop_lit(h, r, "stdout", 6));
    }
    if (fn_len == 3 && memcmp(fn, "sha", 3) == 0) {
      char refbuf[512];
      if (n >= 1 && !verin_is_null(a0)) px_val_to_buf(h, a0, refbuf, sizeof(refbuf));
      else strcpy(refbuf, "HEAD");
      char* argv_git[4] = { (char*)"git", (char*)"rev-parse", refbuf, NULL };
      VerinVal r = px_exec_argv(h, argv_git, NULL, 0, 0, 0, 0);
      return verin_str_trim(h, verin_get_prop_lit(h, r, "stdout", 6));
    }
  }
#endif

  (void)h; (void)ns; (void)ns_len; (void)fn; (void)fn_len;
  (void)a0; (void)a1; (void)a2; (void)a3;
  return VERIN_NULL;
}
