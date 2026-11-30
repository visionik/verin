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
#define _POSIX_C_SOURCE 200809L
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
#include <unistd.h>

#ifdef VERIN_CAP_NET
#include <arpa/inet.h>
#include <netdb.h>
#include <poll.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/un.h>
#endif

#ifdef VERIN_CAP_PROC
#include <sys/wait.h>
#endif

#define VERIN_MASK_OS   (1u << 0)
#define VERIN_MASK_FS   (1u << 1)
#define VERIN_MASK_NET  (1u << 2)
#define VERIN_MASK_PROC (1u << 3)

#ifndef VERIN_POSIX_CAP_MASK
#define VERIN_POSIX_CAP_MASK 0u
#endif

static int g_verin_argc = 0;
static char** g_verin_argv = NULL;

VERIN_API void verin_posix_set_args(int argc, char** argv) {
  g_verin_argc = argc;
  g_verin_argv = argv;
}

static VerinVal px_str_copy(VerinRtHeader* h, const char* s, size_t len) {
  if (!s || len == 0) return verin_str_lit(h, "", 0);
  /* Arena-copy via verin_str_builder so caller can free temporary C buffers safely */
  VerinVal sb = verin_str_builder_new(h);
  sb = verin_str_builder_push(h, sb, verin_str_lit(h, s, (uint32_t)len));
  return verin_str_builder_str(h, sb);
}

static void px_val_to_buf(VerinRtHeader* h, VerinVal v, char* out, size_t cap) {
  VerinVal sv = verin_is_str(v) ? v : verin_to_str(h, v);
  VerinStr* s = verin_as_str(sv);
  size_t n = s->len < cap - 1 ? s->len : cap - 1;
  if (n > 0) memcpy(out, s->ptr, n);
  out[n] = '\0';
}

#if defined(VERIN_CAP_FS) || defined(VERIN_CAP_NET) || defined(VERIN_CAP_PROC)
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
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  px_set_fd_timeout(fd, timeout_ms);
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", sock_path);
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

static int px_tcp_listen(const char* host, int port) {
  signal(SIGPIPE, SIG_IGN);
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  int yes = 1;
  setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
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
      while ((r = read(STDIN_FILENO, buf, sizeof(buf))) > 0 && total < 4u * 1024u * 1024u) {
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
      VerinVal sv = verin_is_str(a1) ? a1 : verin_to_str(h, a1);
      VerinStr* body = verin_as_str(sv);
      int32_t mode = n > 2 ? verin_unbox_i32(a2) : 0;
      px_ensure_parent_dir(path);
      int fd = open(path, O_CREAT | O_TRUNC | O_WRONLY, mode > 0 ? (mode_t)mode : 0600);
      VerinVal r = verin_rec_new(h);
      if (fd < 0) {
        verin_rec_set_lit(h, r, "ok", 2, VERIN_FALSE);
        verin_rec_set_lit(h, r, "path", 4, a0);
        return r;
      }
      bool w_ok = px_write_all(fd, body->ptr, body->len) == 0;
      close(fd);
      if (w_ok && mode > 0) chmod(path, (mode_t)mode);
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
      return px_write_all(fd, s->ptr, s->len) == 0 ? VERIN_TRUE : VERIN_FALSE;
    }
    if (fn_len == 8 && memcmp(fn, "readLine", 8) == 0) {
      int fd = verin_unbox_i32(a0);
      if (fd < 0) return verin_str_lit(h, "", 0);
      char buf[65536];
      size_t i = 0;
      while (i + 1 < sizeof(buf)) {
        char c;
        ssize_t r = read(fd, &c, 1);
        if (r <= 0) break;
        buf[i++] = c;
        if (c == '\n') break;
      }
      buf[i] = '\0';
      return px_str_copy(h, buf, i);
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
      while ((r = read(fd, buf, sizeof(buf))) > 0 && total < 4u * 1024u * 1024u) {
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
      return verin_box_f64((double)px_tcp_listen(host, port));
    }
    if (fn_len == 4 && memcmp(fn, "port", 4) == 0) {
      int fd = verin_unbox_i32(a0);
      if (fd < 0) return verin_box_f64(-1);
      struct sockaddr_in sa;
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
      if (nfds <= 0) {
        if (timeout_ms > 0) poll(NULL, 0, timeout_ms);
        return out;
      }
      if (nfds > 1024) nfds = 1024;
      struct pollfd pfds[1024];
      for (int32_t i = 0; i < nfds; i++) {
        pfds[i].fd = verin_unbox_i32(verin_iter_get(a0, i));
        pfds[i].events = POLLIN;
        pfds[i].revents = 0;
      }
      int pr = poll(pfds, (nfds_t)nfds, timeout_ms);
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
      if (argc_extra > 32) argc_extra = 32;
      char* argv_exec[34];
      argv_exec[0] = bin;
      for (int32_t i = 0; i < argc_extra; i++) {
        VerinVal item = verin_iter_get(a1, i);
        VerinVal sv = verin_is_str(item) ? item : verin_to_str(h, item);
        VerinStr* s = verin_as_str(sv);
        char* cp = (char*)malloc(s->len + 1u);
        if (s->len > 0) memcpy(cp, s->ptr, s->len);
        cp[s->len] = '\0';
        argv_exec[i + 1] = cp;
      }
      argv_exec[argc_extra + 1] = NULL;

      VerinVal res = verin_rec_new(h);
      int in_p[2], out_p[2], err_p[2];
      if (pipe(in_p) != 0 || pipe(out_p) != 0 || pipe(err_p) != 0) {
        for (int32_t i = 0; i < argc_extra; i++) free(argv_exec[i + 1]);
        verin_rec_set_lit(h, res, "ok", 2, VERIN_FALSE);
        verin_rec_set_lit(h, res, "exitCode", 8, verin_box_f64(-1));
        verin_rec_set_lit(h, res, "stdout", 6, verin_str_lit(h, "", 0));
        verin_rec_set_lit(h, res, "stderr", 6, verin_str_lit(h, "", 0));
        return res;
      }
      pid_t pid = fork();
      if (pid < 0) {
        close(in_p[0]); close(in_p[1]);
        close(out_p[0]); close(out_p[1]);
        close(err_p[0]); close(err_p[1]);
        for (int32_t i = 0; i < argc_extra; i++) free(argv_exec[i + 1]);
        verin_rec_set_lit(h, res, "ok", 2, VERIN_FALSE);
        verin_rec_set_lit(h, res, "exitCode", 8, verin_box_f64(-1));
        verin_rec_set_lit(h, res, "stdout", 6, verin_str_lit(h, "", 0));
        verin_rec_set_lit(h, res, "stderr", 6, verin_str_lit(h, "", 0));
        return res;
      }
      if (pid == 0) {
        dup2(in_p[0], STDIN_FILENO);
        dup2(out_p[1], STDOUT_FILENO);
        dup2(err_p[1], STDERR_FILENO);
        close(in_p[0]); close(in_p[1]);
        close(out_p[0]); close(out_p[1]);
        close(err_p[0]); close(err_p[1]);
        execvp(bin, argv_exec);
        _exit(127);
      }
      close(in_p[0]); close(out_p[1]); close(err_p[1]);
      if (n > 2 && !verin_is_null(a2)) {
        VerinVal sv = verin_is_str(a2) ? a2 : verin_to_str(h, a2);
        VerinStr* s = verin_as_str(sv);
        if (s->len > 0) px_write_all(in_p[1], s->ptr, s->len);
      }
      close(in_p[1]);

      VerinVal out_sb = verin_str_builder_new(h);
      VerinVal err_sb = verin_str_builder_new(h);
      char tmp[4096];
      ssize_t r;
      while ((r = read(out_p[0], tmp, sizeof(tmp))) > 0) {
        out_sb = verin_str_builder_push(h, out_sb, verin_str_lit(h, tmp, (uint32_t)r));
      }
      while ((r = read(err_p[0], tmp, sizeof(tmp))) > 0) {
        err_sb = verin_str_builder_push(h, err_sb, verin_str_lit(h, tmp, (uint32_t)r));
      }
      close(out_p[0]); close(err_p[0]);
      int status = 0;
      waitpid(pid, &status, 0);
      int code = WIFEXITED(status) ? WEXITSTATUS(status) : 1;
      for (int32_t i = 0; i < argc_extra; i++) free(argv_exec[i + 1]);

      verin_rec_set_lit(h, res, "ok", 2, code == 0 ? VERIN_TRUE : VERIN_FALSE);
      verin_rec_set_lit(h, res, "exitCode", 8, verin_box_f64((double)code));
      verin_rec_set_lit(h, res, "stdout", 6, verin_str_builder_str(h, out_sb));
      verin_rec_set_lit(h, res, "stderr", 6, verin_str_builder_str(h, err_sb));
      return res;
    }
  }
#endif

  (void)a0; (void)a1; (void)a2;
  return VERIN_NULL;
}
