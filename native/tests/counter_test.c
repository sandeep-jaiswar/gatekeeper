/* C ABI test for the counter fixture (test-fixtures/ir/counter.ir.json).
 * Expectations are computed by hand from the spec, not from the library:
 *   Start (no params): OFF -> ON with armed = 1 (priority 0); from ON, the priority-1 fallback sets armed = 1;
 *                      from PAUSED nothing is enabled.
 *   Add amount (0..5): from ON, count + amount <= 10 adds to count; count + amount > 10 sets PAUSED.
 * State order: mode (0 OFF, 1 ON, 2 PAUSED), count (0..10), armed (0 or 1). */
#include <stdio.h>
#include <stdint.h>
#include "gk_counter.h"

enum { OFF, ON, PAUSED };
enum { EV_START, EV_ADD };

static int failures = 0;

#define CHECK(cond)                                                    \
  do {                                                                 \
    if (!(cond)) {                                                     \
      fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
      failures++;                                                      \
    }                                                                  \
  } while (0)

/* Applies one event and checks the full output against the expected applied flag and state. */
static void expect_step(const int64_t *state, uint32_t event, const int64_t *params, int64_t applied,
                        const int64_t *next, const char *what) {
  int64_t out[GK_COUNTER_STATE_SLOTS + 1];
  int32_t rc = gk_counter_step(state, event, params, out);
  if (rc != 0) fprintf(stderr, "%s: rc %d\n", what, rc);
  CHECK(rc == 0);
  CHECK(out[0] == applied);
  for (int i = 0; i < GK_COUNTER_STATE_SLOTS; i++) {
    if (out[i + 1] != next[i]) fprintf(stderr, "%s: slot %d is %lld, expected %lld\n", what, i, (long long)out[i + 1], (long long)next[i]);
    CHECK(out[i + 1] == next[i]);
  }
}

static void expect_rc(const int64_t *state, uint32_t event, const int64_t *params, int32_t expected, const char *what) {
  int64_t out[GK_COUNTER_STATE_SLOTS + 1] = {0};
  int32_t rc = gk_counter_step(state, event, params, out);
  if (rc != expected) fprintf(stderr, "%s: rc %d, expected %d\n", what, rc, expected);
  CHECK(rc == expected);
}

int main(void) {
  CHECK(gk_counter_init() == 0);
  CHECK(gk_counter_init() == 0); /* second call is a no-op */
  CHECK(gk_counter_abi_version() == GK_COUNTER_ABI_VERSION);
  CHECK(GK_COUNTER_ABI_VERSION == 0x5eed0001u);
  CHECK(GK_COUNTER_STATE_SLOTS == 3);
  CHECK(GK_COUNTER_MAX_PARAMS == 1);

  int64_t s[3] = {OFF, 0, 0};
  int64_t n[3];
  int64_t p[1];

  /* Start from OFF: priority 0 wins, so mode becomes ON (not the fallback's mode-unchanged result). */
  expect_step(s, EV_START, NULL, 1, (int64_t[]){ON, 0, 1}, "start from OFF");

  /* Start from ON: only the priority-1 fallback is enabled. */
  int64_t on1[3] = {ON, 0, 1};
  expect_step(on1, EV_START, NULL, 1, (int64_t[]){ON, 0, 1}, "start from ON (fallback)");

  /* Add 5 from ON with count 0: 0 + 5 <= 10. */
  p[0] = 5;
  expect_step(on1, EV_ADD, p, 1, (int64_t[]){ON, 5, 1}, "add 5");

  /* Add 5 from count 8: 8 + 5 > 10, so the second Add transition sets PAUSED; count is unchanged. */
  int64_t on8[3] = {ON, 8, 1};
  p[0] = 5;
  expect_step(on8, EV_ADD, p, 1, (int64_t[]){PAUSED, 8, 1}, "add 5 from 8 overflows the cap");
  int64_t on5[3] = {ON, 5, 1};

  /* Add from PAUSED: nothing is enabled, so applied = 0 and the state is unchanged. */
  int64_t paused[3] = {PAUSED, 8, 1};
  p[0] = 1;
  expect_step(paused, EV_ADD, p, 0, paused, "add while paused");

  /* Start from PAUSED: the fallback guard is false, so nothing is enabled. */
  expect_step(paused, EV_START, NULL, 0, paused, "start while paused");

  /* Parameter out of range: applied = 0, state unchanged (C side check and the Lean range check agree). */
  p[0] = 9;
  expect_step(on5, EV_ADD, p, 0, on5, "amount 9 above range");
  p[0] = -1;
  expect_step(on5, EV_ADD, p, 0, on5, "amount -1 below range");

  /* Missing parameter pointer for an event with parameters: applied = 0. */
  expect_step(on5, EV_ADD, NULL, 0, on5, "add with NULL params");

  /* Boundary: count 10 plus amount 0 stays within the cap. */
  int64_t on10[3] = {ON, 10, 0};
  p[0] = 0;
  expect_step(on10, EV_ADD, p, 1, (int64_t[]){ON, 10, 0}, "add 0 at the cap");

  /* Invalid event index: -1. */
  expect_rc(s, 2, NULL, -1, "event index 2 is invalid");
  expect_rc(s, 99, NULL, -1, "event index 99 is invalid");

  /* Input state out of bounds: -2 (count above max, enum ordinal above max, bool not 0 or 1). */
  int64_t bad_count[3] = {ON, 11, 0};
  expect_rc(bad_count, EV_START, NULL, -2, "count 11 is out of bounds");
  int64_t bad_mode[3] = {3, 0, 0};
  expect_rc(bad_mode, EV_START, NULL, -2, "mode 3 is out of bounds");
  int64_t bad_bool[3] = {OFF, 0, 2};
  expect_rc(bad_bool, EV_START, NULL, -2, "armed 2 is out of bounds");
  expect_rc(NULL, EV_START, NULL, -2, "NULL state");

  /* Writing the state back into the same array is allowed by the ABI: check the copy in place. */
  n[0] = OFF; n[1] = 0; n[2] = 0;
  int64_t out[4];
  CHECK(gk_counter_step(n, EV_START, NULL, out) == 0);
  CHECK(out[0] == 1 && out[1] == ON && out[2] == 0 && out[3] == 1);

  if (failures) {
    fprintf(stderr, "%d check(s) failed\n", failures);
    return 1;
  }
  printf("counter native test: all checks passed\n");
  return 0;
}
