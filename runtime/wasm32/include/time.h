#ifndef _WASM32_TIME_H
#define _WASM32_TIME_H

#include <stdint.h>

typedef int64_t time_t;

#define CLOCK_REALTIME  0
#define CLOCK_MONOTONIC 1

struct timespec {
  time_t tv_sec;
  long tv_nsec;
};

struct tm {
  int tm_sec;
  int tm_min;
  int tm_hour;
  int tm_mday;
  int tm_mon;
  int tm_year;
  int tm_wday;
  int tm_yday;
  int tm_isdst;
};

int clock_gettime(int clk_id, struct timespec* tp);
time_t time(time_t* tloc);
struct tm* gmtime_r(const time_t* timep, struct tm* result);

#endif
