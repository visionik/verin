/*
 * Verin Bounded Persistent Native Worker Pool (`runtime/verin_pool.c`)
 *
 * Implements structured concurrency primitives (`parallel`, `race`, `| par`):
 *   - Lazily initializes ONE bounded persistent pthread worker pool (`pthread_once`).
 *   - Cleanly joins all pool threads at process exit (`atexit`) for 0 leaks under LSan/TSan.
 *   - Every task runs with a thread-private `%MachineState` copy + private `VerinArena` +
 *     frozen `VERIN_FLAG_SHARED` durable fields (0 data races).
 *   - `race` attaches a shared `VerinCancelToken` so the first winning branch cancels all
 *     losing branches (including in-flight subprocesses/sockets when `verin_posix.c` is linked)
 *     and joins all workers before returning.
 */
#define _POSIX_C_SOURCE 200809L
#if defined(__APPLE__) && !defined(_DARWIN_C_SOURCE)
#define _DARWIN_C_SOURCE 1
#endif
#include "verin_rt.h"

#include <pthread.h>
#include <setjmp.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#if defined(__GNUC__) || defined(__clang__)
__attribute__((weak)) int verin_cancel_init(VerinCancelToken* tok, int64_t timeout_ms) {
  (void)tok; (void)timeout_ms;
  return 0;
}
__attribute__((weak)) void verin_cancel_trigger(VerinCancelToken* tok, uint32_t reason) {
  (void)tok; (void)reason;
}
__attribute__((weak)) void verin_cancel_destroy(VerinCancelToken* tok) {
  (void)tok;
}
#endif

static void pool_cancel_init(VerinCancelToken* tok, int64_t timeout_ms) {
  memset(tok, 0, sizeof(*tok));
  tok->wake_rd = -1;
  tok->wake_wr = -1;
#if defined(__GNUC__) || defined(__clang__)
  if (verin_cancel_init) {
    (void)verin_cancel_init(tok, timeout_ms);
    return;
  }
#endif
  (void)timeout_ms;
}

static void pool_cancel_trigger(VerinCancelToken* tok, uint32_t reason) {
#if defined(__GNUC__) || defined(__clang__)
  if (verin_cancel_trigger) {
    verin_cancel_trigger(tok, reason);
    return;
  }
#endif
  uint32_t expected = VERIN_CANCEL_NONE;
  (void)__atomic_compare_exchange_n(&tok->cancelled, &expected, reason, false, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);
}

static void pool_cancel_destroy(VerinCancelToken* tok) {
#if defined(__GNUC__) || defined(__clang__)
  if (verin_cancel_destroy) {
    verin_cancel_destroy(tok);
    return;
  }
#endif
}

typedef struct PoolGroup PoolGroup;

typedef struct PoolJob {
  PoolGroup* group;
  uint32_t slot;
  VerinParTaskFn fn;
  void* env;
  int32_t arg_idx;
  struct PoolJob* next;
} PoolJob;

struct PoolGroup {
  const uint8_t* frozen_state;
  size_t state_size;
  int32_t fuel_limit;
  uint8_t fast_mode;
  const VerinCapAttenuation* cap_att;
  int64_t within_deadline_ns;
  uint32_t stderr_tail_bytes;
  uint32_t kill_grace_ms;
  VerinCancelToken* cancel_tok;
  bool is_race;

  VerinVal* results;
  uint8_t* ok_flags;
  int32_t winner_slot;

  pthread_mutex_t mu;
  pthread_cond_t done_cv;
  uint32_t remaining;
};

static pthread_once_t g_pool_once = PTHREAD_ONCE_INIT;
static pthread_mutex_t g_pool_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_pool_cv = PTHREAD_COND_INITIALIZER;
static pthread_t* g_pool_threads = NULL;
static int g_pool_size = 0;
static bool g_pool_stop = false;
static PoolJob* g_q_head = NULL;
static PoolJob* g_q_tail = NULL;
static __thread int tls_in_pool_worker = 0;

static void pool_execute_job(PoolJob* job) {
  PoolGroup* g = job->group;
  size_t alloc_sz = g->state_size >= sizeof(VerinRtHeader) ? g->state_size : sizeof(VerinRtHeader);
  uint8_t* worker_mem = (uint8_t*)calloc(1, alloc_sz);
  if (!worker_mem) abort();

  VerinRtHeader* wh = (VerinRtHeader*)worker_mem;
  verin_rt_init(wh, 0, g->fuel_limit, g->fast_mode);
  if (alloc_sz > sizeof(VerinRtHeader) && g->frozen_state) {
    memcpy(worker_mem + sizeof(VerinRtHeader), g->frozen_state + sizeof(VerinRtHeader), alloc_sz - sizeof(VerinRtHeader));
  }
  if (g->cancel_tok) verin_rt_set_cancel(wh, g->cancel_tok);
  if (g->cap_att) verin_rt_set_cap_attenuation(wh, g->cap_att);
  if (g->stderr_tail_bytes > 0 || g->kill_grace_ms > 0) {
    verin_rt_set_proc_limits(wh, g->stderr_tail_bytes, g->kill_grace_ms);
  }
  if (g->within_deadline_ns > 0) {
    (void)verin_rt_within_push_ms(wh, 0.0);
    if (wh->extra) wh->extra->within_deadline_ns = g->within_deadline_ns;
  }

  VerinVal raw_res = VERIN_NULL;
  bool ok = true;
  jmp_buf jb;
  verin_rt_set_trap_jmp(wh, &jb);
  if (setjmp(jb) != 0) {
    ok = false;
    raw_res = VERIN_NULL;
  } else {
    raw_res = job->fn(wh, job->env, job->arg_idx);
    if (g->is_race && verin_is_record(raw_res)) {
      VerinVal okv = verin_get_prop_lit(wh, raw_res, "ok", 2);
      if (okv == VERIN_FALSE) ok = false;
    }
  }
  verin_rt_set_trap_jmp(wh, NULL);

  VerinVal frozen_res = ok ? verin_freeze_shared(NULL, raw_res) : VERIN_NULL;
  verin_rt_destroy(wh);
  free(worker_mem);

  g->results[job->slot] = frozen_res;
  g->ok_flags[job->slot] = ok ? 1u : 0u;

  if (g->is_race && ok) {
    int32_t expected = -1;
    if (__atomic_compare_exchange_n(&g->winner_slot, &expected, (int32_t)job->slot, false, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
      if (g->cancel_tok) pool_cancel_trigger(g->cancel_tok, VERIN_CANCEL_CANCELLED);
    }
  }

  pthread_mutex_lock(&g->mu);
  g->remaining--;
  if (g->remaining == 0) pthread_cond_signal(&g->done_cv);
  pthread_mutex_unlock(&g->mu);
}

static void* pool_worker_main(void* arg) {
  (void)arg;
  tls_in_pool_worker = 1;
  for (;;) {
    pthread_mutex_lock(&g_pool_mu);
    while (!g_q_head && !g_pool_stop) {
      pthread_cond_wait(&g_pool_cv, &g_pool_mu);
    }
    if (!g_q_head && g_pool_stop) {
      pthread_mutex_unlock(&g_pool_mu);
      break;
    }
    PoolJob* job = g_q_head;
    g_q_head = job->next;
    if (!g_q_head) g_q_tail = NULL;
    pthread_mutex_unlock(&g_pool_mu);

    pool_execute_job(job);
  }
  return NULL;
}

static void pool_shutdown_atexit(void) {
  pthread_mutex_lock(&g_pool_mu);
  g_pool_stop = true;
  pthread_cond_broadcast(&g_pool_cv);
  pthread_mutex_unlock(&g_pool_mu);
  for (int i = 0; i < g_pool_size; i++) {
    pthread_join(g_pool_threads[i], NULL);
  }
  free(g_pool_threads);
  g_pool_threads = NULL;
  g_pool_size = 0;
}

static void pool_init_once(void) {
  int n = 0;
  const char* ev = getenv("VERIN_WORKERS");
  if (ev && *ev) n = atoi(ev);
  if (n <= 0) {
    long ncpu = sysconf(_SC_NPROCESSORS_ONLN);
    n = ncpu > 0 ? (int)ncpu : 2;
  }
  if (n < 2) n = 2;
  if (n > 64) n = 64;
  g_pool_threads = (pthread_t*)calloc((size_t)n, sizeof(pthread_t));
  if (!g_pool_threads) abort();
  g_pool_size = 0;
  for (int i = 0; i < n; i++) {
    if (pthread_create(&g_pool_threads[i], NULL, pool_worker_main, NULL) == 0) {
      g_pool_size++;
    }
  }
  atexit(pool_shutdown_atexit);
}

static uint8_t* freeze_parent_state(
  VerinRtHeader* parent_h,
  size_t state_size,
  const uint32_t* val_field_offsets,
  uint32_t num_val_fields
) {
  size_t alloc_sz = state_size >= sizeof(VerinRtHeader) ? state_size : sizeof(VerinRtHeader);
  uint8_t* frozen = (uint8_t*)calloc(1, alloc_sz);
  if (!frozen) abort();
  if (parent_h && alloc_sz > sizeof(VerinRtHeader)) {
    memcpy(frozen + sizeof(VerinRtHeader), ((const uint8_t*)parent_h) + sizeof(VerinRtHeader), alloc_sz - sizeof(VerinRtHeader));
    for (uint32_t i = 0; i < num_val_fields; i++) {
      uint32_t off = val_field_offsets[i];
      if (off >= sizeof(VerinRtHeader) && (size_t)off + sizeof(VerinVal) <= alloc_sz) {
        VerinVal orig;
        memcpy(&orig, frozen + off, sizeof(VerinVal));
        VerinVal fv = verin_freeze_shared(NULL, orig);
        memcpy(frozen + off, &fv, sizeof(VerinVal));
      }
    }
  }
  return frozen;
}

static void release_frozen_state(
  uint8_t* frozen,
  size_t state_size,
  const uint32_t* val_field_offsets,
  uint32_t num_val_fields
) {
  if (!frozen) return;
  size_t alloc_sz = state_size >= sizeof(VerinRtHeader) ? state_size : sizeof(VerinRtHeader);
  for (uint32_t i = 0; i < num_val_fields; i++) {
    uint32_t off = val_field_offsets[i];
    if (off >= sizeof(VerinRtHeader) && (size_t)off + sizeof(VerinVal) <= alloc_sz) {
      VerinVal fv;
      memcpy(&fv, frozen + off, sizeof(VerinVal));
      verin_val_release(fv);
    }
  }
  free(frozen);
}

static void run_pool_group(
  VerinRtHeader* parent_h,
  size_t state_size,
  const uint32_t* val_field_offsets,
  uint32_t num_val_fields,
  PoolJob* jobs,
  uint32_t count,
  bool is_race,
  int32_t max_workers,
  VerinVal* out_results,
  uint8_t* out_ok,
  int32_t* out_winner
) {
  (void)max_workers;
  if (count == 0) {
    if (out_winner) *out_winner = -1;
    return;
  }

  uint8_t* frozen = freeze_parent_state(parent_h, state_size, val_field_offsets, num_val_fields);
  VerinCancelToken race_tok;
  VerinCancelToken* active_tok = verin_rt_get_cancel(parent_h);
  if (is_race) {
    pool_cancel_init(&race_tok, 0);
    active_tok = &race_tok;
  }

  PoolGroup g;
  memset(&g, 0, sizeof(g));
  g.frozen_state = frozen;
  g.state_size = state_size;
  g.fuel_limit = parent_h ? parent_h->fuel_limit : 1000000;
  g.fast_mode = parent_h ? (parent_h->check_invariants ? 0u : 1u) : 0u;
  g.cap_att = verin_rt_get_cap_attenuation(parent_h);
  g.within_deadline_ns = (parent_h && parent_h->extra) ? parent_h->extra->within_deadline_ns : 0;
  g.stderr_tail_bytes = (parent_h && parent_h->extra) ? parent_h->extra->stderr_tail_bytes : 0u;
  g.kill_grace_ms = (parent_h && parent_h->extra) ? parent_h->extra->kill_grace_ms : 0u;
  g.cancel_tok = active_tok;
  g.is_race = is_race;
  g.results = out_results;
  g.ok_flags = out_ok;
  g.winner_slot = -1;
  g.remaining = count;
  pthread_mutex_init(&g.mu, NULL);
  pthread_cond_init(&g.done_cv, NULL);

  for (uint32_t i = 0; i < count; i++) {
    jobs[i].group = &g;
    jobs[i].slot = i;
    jobs[i].next = NULL;
  }

  if (tls_in_pool_worker > 0 || count == 1u) {
    /* Nested inside pool worker or single item: execute inline to guarantee zero deadlock */
    for (uint32_t i = 0; i < count; i++) {
      pool_execute_job(&jobs[i]);
      if (is_race && __atomic_load_n(&g.winner_slot, __ATOMIC_ACQUIRE) >= 0) {
        for (uint32_t j = i + 1u; j < count; j++) {
          out_results[j] = VERIN_NULL;
          out_ok[j] = 0u;
        }
        break;
      }
    }
  } else {
    pthread_once(&g_pool_once, pool_init_once);
    pthread_mutex_lock(&g_pool_mu);
    for (uint32_t i = 0; i < count; i++) {
      if (g_q_tail) g_q_tail->next = &jobs[i];
      else g_q_head = &jobs[i];
      g_q_tail = &jobs[i];
    }
    pthread_cond_broadcast(&g_pool_cv);
    pthread_mutex_unlock(&g_pool_mu);

    pthread_mutex_lock(&g.mu);
    while (g.remaining > 0) {
      pthread_cond_wait(&g.done_cv, &g.mu);
    }
    pthread_mutex_unlock(&g.mu);
  }

  if (out_winner) *out_winner = __atomic_load_n(&g.winner_slot, __ATOMIC_ACQUIRE);

  pthread_mutex_destroy(&g.mu);
  pthread_cond_destroy(&g.done_cv);
  if (is_race) pool_cancel_destroy(&race_tok);
  release_frozen_state(frozen, state_size, val_field_offsets, num_val_fields);
}

VERIN_API VerinVal verin_pool_parallel(
  VerinRtHeader* parent_h,
  size_t state_size,
  const uint32_t* val_field_offsets,
  uint32_t num_val_fields,
  const VerinParBranch* branches,
  uint32_t count,
  int32_t max_workers
) {
  VerinVal rec = verin_rec_new(parent_h);
  if (count == 0 || !branches) return rec;

  PoolJob* jobs = (PoolJob*)calloc(count, sizeof(PoolJob));
  VerinVal* results = (VerinVal*)calloc(count, sizeof(VerinVal));
  uint8_t* ok_flags = (uint8_t*)calloc(count, sizeof(uint8_t));
  if (!jobs || !results || !ok_flags) abort();

  for (uint32_t i = 0; i < count; i++) {
    jobs[i].fn = branches[i].fn;
    jobs[i].env = branches[i].env;
    jobs[i].arg_idx = (int32_t)i;
  }

  run_pool_group(parent_h, state_size, val_field_offsets, num_val_fields, jobs, count, false, max_workers, results, ok_flags, NULL);

  for (uint32_t i = 0; i < count; i++) {
    verin_rec_set_lit(parent_h, rec, branches[i].name, branches[i].name_len, results[i]);
    verin_defer_release(parent_h, results[i]);
  }

  free(jobs);
  free(results);
  free(ok_flags);
  return rec;
}

VERIN_API VerinVal verin_pool_race(
  VerinRtHeader* parent_h,
  size_t state_size,
  const uint32_t* val_field_offsets,
  uint32_t num_val_fields,
  const VerinParBranch* branches,
  uint32_t count,
  int32_t max_workers
) {
  VerinVal rec = verin_rec_new(parent_h);
  if (count == 0 || !branches) return rec;

  PoolJob* jobs = (PoolJob*)calloc(count, sizeof(PoolJob));
  VerinVal* results = (VerinVal*)calloc(count, sizeof(VerinVal));
  uint8_t* ok_flags = (uint8_t*)calloc(count, sizeof(uint8_t));
  if (!jobs || !results || !ok_flags) abort();

  for (uint32_t i = 0; i < count; i++) {
    jobs[i].fn = branches[i].fn;
    jobs[i].env = branches[i].env;
    jobs[i].arg_idx = (int32_t)i;
  }

  int32_t winner = -1;
  run_pool_group(parent_h, state_size, val_field_offsets, num_val_fields, jobs, count, true, max_workers, results, ok_flags, &winner);

  if (winner >= 0 && (uint32_t)winner < count) {
    verin_rec_set_lit(parent_h, rec, "winner", 6, verin_str_lit(parent_h, branches[winner].name, branches[winner].name_len));
    verin_rec_set_lit(parent_h, rec, "value", 5, results[winner]);
    verin_defer_release(parent_h, results[winner]);
    for (uint32_t i = 0; i < count; i++) {
      if ((int32_t)i != winner) verin_val_release(results[i]);
    }
  } else {
    for (uint32_t i = 0; i < count; i++) verin_val_release(results[i]);
    verin_rec_set_lit(parent_h, rec, "winner", 6, VERIN_NULL);
    verin_rec_set_lit(parent_h, rec, "value", 5, VERIN_NULL);
  }

  free(jobs);
  free(results);
  free(ok_flags);
  return rec;
}

typedef struct ParMapEnv {
  VerinVal* frozen_items;
  VerinParTaskFn user_fn;
  void* user_env;
} ParMapEnv;

static VerinVal par_map_trampoline(VerinRtHeader* worker_h, void* env, int32_t idx) {
  ParMapEnv* me = (ParMapEnv*)env;
  worker_h->subject = me->frozen_items[idx];
  return me->user_fn(worker_h, me->user_env, idx);
}

VERIN_API VerinVal verin_pool_par_map(
  VerinRtHeader* parent_h,
  size_t state_size,
  const uint32_t* val_field_offsets,
  uint32_t num_val_fields,
  VerinVal list_v,
  VerinParTaskFn fn,
  void* env,
  int32_t max_workers
) {
  int32_t n = verin_iter_len(list_v);
  VerinVal out = verin_list_new(parent_h);
  if (n <= 0 || !fn) return out;

  uint32_t count = (uint32_t)n;
  VerinVal* frozen_items = (VerinVal*)calloc(count, sizeof(VerinVal));
  PoolJob* jobs = (PoolJob*)calloc(count, sizeof(PoolJob));
  VerinVal* results = (VerinVal*)calloc(count, sizeof(VerinVal));
  uint8_t* ok_flags = (uint8_t*)calloc(count, sizeof(uint8_t));
  if (!frozen_items || !jobs || !results || !ok_flags) abort();

  for (uint32_t i = 0; i < count; i++) {
    frozen_items[i] = verin_freeze_shared(NULL, verin_iter_get(list_v, (int32_t)i));
  }

  ParMapEnv me = { frozen_items, fn, env };
  for (uint32_t i = 0; i < count; i++) {
    jobs[i].fn = par_map_trampoline;
    jobs[i].env = &me;
    jobs[i].arg_idx = (int32_t)i;
  }

  run_pool_group(parent_h, state_size, val_field_offsets, num_val_fields, jobs, count, false, max_workers, results, ok_flags, NULL);

  for (uint32_t i = 0; i < count; i++) {
    verin_list_push(parent_h, out, results[i]);
    verin_defer_release(parent_h, results[i]);
    verin_val_release(frozen_items[i]);
  }

  free(frozen_items);
  free(jobs);
  free(results);
  free(ok_flags);
  return out;
}

typedef struct {
  VerinRtHeader* parent_h;
  VerinParForFn fn;
  int64_t lo;
  int64_t hi;
  void* env;
} ParForTask;

static void* par_for_worker(void* arg) {
  ParForTask* t = (ParForTask*)arg;
  if (t && t->fn && t->hi > t->lo) {
    t->fn(t->parent_h, t->lo, t->hi, t->env);
  }
  return NULL;
}

VERIN_API void verin_pool_par_for(
  VerinRtHeader* parent_h,
  int64_t lo,
  int64_t hi,
  VerinParForFn fn,
  void* env,
  int32_t max_workers
) {
  if (!fn || hi <= lo) return;
  int64_t total = hi - lo;
  if (total < 64 || max_workers == 1) {
    fn(parent_h, lo, hi, env);
    return;
  }
  long ncpu = sysconf(_SC_NPROCESSORS_ONLN);
  int32_t nw = max_workers > 0 ? max_workers : (ncpu > 0 ? (int32_t)ncpu : 4);
  if (nw > 16) nw = 16;
  if ((int64_t)nw > total / 32) nw = (int32_t)(total / 32);
  if (nw <= 1) {
    fn(parent_h, lo, hi, env);
    return;
  }

  pthread_t tids[16];
  ParForTask tasks[16];
  int64_t base_chunk = total / nw;
  int64_t rem = total % nw;
  int64_t cur = lo;
  for (int32_t i = 0; i < nw; i++) {
    int64_t sz = base_chunk + (i < rem ? 1 : 0);
    tasks[i].parent_h = parent_h;
    tasks[i].fn = fn;
    tasks[i].lo = cur;
    tasks[i].hi = cur + sz;
    tasks[i].env = env;
    cur += sz;
  }

  int32_t spawned = 0;
  for (int32_t i = 1; i < nw; i++) {
    if (pthread_create(&tids[i], NULL, par_for_worker, &tasks[i]) == 0) {
      spawned++;
    } else {
      /* Fallback: execute chunk inline if thread creation fails */
      tasks[i].fn(parent_h, tasks[i].lo, tasks[i].hi, tasks[i].env);
      tasks[i].hi = tasks[i].lo;
    }
  }
  /* Execute chunk 0 on calling thread */
  tasks[0].fn(parent_h, tasks[0].lo, tasks[0].hi, tasks[0].env);
  for (int32_t i = 1; i < nw; i++) {
    if (tasks[i].hi > tasks[i].lo) {
      pthread_join(tids[i], NULL);
    }
  }
  (void)spawned;
}
