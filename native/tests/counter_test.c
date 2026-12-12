/* C ABI test for the counter example (spec/counter.yaml, generated IR spec/counter.ir.json).
 * Expectations are computed by hand from the spec, not from the library:
 *   Start (no params): IDLE -> RUNNING, armed = 1. Only from IDLE.
 *   Tick by (0..3): from RUNNING, count + by < 10 adds to count; count + by == 10 sets count = 10 and DONE.
 *   Anything else is not applied. An out-of-range parameter is not applied (param-range).
 * State slots, in IR order: phase (0 IDLE, 1 RUNNING, 2 DONE), count (0..10), armed (0 or 1). */
#include <stddef.h>
#include <stdint.h>
/* The clang that ships with the Lean toolchain on Windows has no hosted C headers; declare the one function used. */
#if defined(__has_include)
#if __has_include(<stdio.h>)
#include <stdio.h>
#define GK_HAVE_STDIO 1
#endif
#endif
#ifndef GK_HAVE_STDIO
int printf(const char *, ...);
#define fprintf(stream, ...) printf(__VA_ARGS__)
#define stderr 0
#endif
#include "gk_counter.h"

enum { IDLE, RUNNING, DONE };
enum { EV_START, EV_TICK };

static int failures = 0;

#define CHECK(cond)                                                    \
  do {                                                                 \
    if (!(cond)) {                                                     \
      fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
      failures++;                                                      \
    }                                                                  \
  } while (0)

/* Applies one event and checks the return code, the applied flag and the full resulting state. */
static void expect_step(const int64_t *state, uint32_t event, const int64_t *params, int32_t rc_expected,
                        int64_t applied_expected, const int64_t *next, const char *what) {
  int64_t out[GK_COUNTER_STATE_SLOTS + 1];
  int32_t rc = gk_counter_step(state, event, params, out);
  if (rc != rc_expected) fprintf(stderr, "%s: rc %d, expected %d\n", what, rc, rc_expected);
  CHECK(rc == rc_expected);
  if (rc_expected != 0) return;
  if (out[0] != applied_expected) fprintf(stderr, "%s: applied %lld\n", what, (long long)out[0]);
  CHECK(out[0] == applied_expected);
  for (int i = 0; i < GK_COUNTER_STATE_SLOTS; i++) {
    if (out[i + 1] != next[i]) fprintf(stderr, "%s: slot %d is %lld, expected %lld\n", what, i,
                                       (long long)out[i + 1], (long long)next[i]);
    CHECK(out[i + 1] == next[i]);
  }
}

int main(void) {
  CHECK(gk_counter_init() == 0);
  CHECK(gk_counter_abi_version() == GK_COUNTER_ABI_VERSION);

  const int64_t idle[3] = {IDLE, 0, 0};
  const int64_t running[3] = {RUNNING, 0, 1};
  const int64_t at7[3] = {RUNNING, 7, 1};
  const int64_t done[3] = {DONE, 10, 1};

  /* Tick before Start is not enabled: applied 0, state unchanged. */
  int64_t by2[1] = {2};
  expect_step(idle, EV_TICK, by2, 0, 0, idle, "tick while idle");

  /* Start from IDLE arms the counter. */
  expect_step(idle, EV_START, NULL, 0, 1, running, "start from idle");

  /* Start again is not enabled from RUNNING. */
  expect_step(running, EV_START, NULL, 0, 0, running, "start twice");

  /* Tick by 3 from RUNNING adds to count. */
  int64_t by3[1] = {3};
  const int64_t after3[3] = {RUNNING, 3, 1};
  expect_step(running, EV_TICK, by3, 0, 1, after3, "tick by 3");

  /* A parameter outside 0..3 is refused without changing state. */
  int64_t by4[1] = {4};
  expect_step(after3, EV_TICK, by4, 0, 0, after3, "tick by 4 (out of range)");

  /* Reaching exactly 10 finishes the counter. */
  expect_step(at7, EV_TICK, by3, 0, 1, done, "tick to 10");

  /* DONE has no enabled Tick. */
  expect_step(done, EV_TICK, by2, 0, 0, done, "tick after done");

  /* Input state outside the declared bounds is an error (-2). */
  const int64_t too_big[3] = {RUNNING, 11, 1};
  expect_step(too_big, EV_TICK, by2, -2, 0, NULL, "state count above the bound");

  /* An event index outside the spec is an error (-1). */
  expect_step(idle, 9, NULL, -1, 0, NULL, "invalid event index");

  if (failures) {
    fprintf(stderr, "%d check(s) failed\n", failures);
    return 1;
  }
  printf("counter C ABI test: all checks passed\n");
  return 0;
}
