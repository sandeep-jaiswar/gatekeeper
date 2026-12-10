/* Calls the compiled Lean model through the C ABI and checks the reference behaviour.
 * Covers the same cases as spec/traces/ (partial fill, overfill rejected, zero-quantity submit). */
#include <stdio.h>
#include "gk_order_lifecycle.h"

enum { DRAFT, NEW, ACCEPTED, PARTIALLY_FILLED, FILLED, CANCELLED, REJECTED };
enum { EV_SUBMIT, EV_ACCEPT, EV_FILL, EV_CANCEL, EV_REJECT };

static int failures = 0;

#define CHECK(cond)                                                     \
  do {                                                                  \
    if (!(cond)) {                                                      \
      fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);  \
      failures++;                                                       \
    }                                                                   \
  } while (0)

static gk_order_lifecycle_result step(gk_order_lifecycle_state s, uint8_t ev, uint64_t qty) {
  return gk_order_lifecycle_step(s, ev, qty);
}

int main(void) {
  CHECK(gk_order_lifecycle_init() == 0);
  CHECK(gk_order_lifecycle_init() == 0); /* second call is a no-op */
  CHECK(gk_order_lifecycle_abi_version() == GK_ORDER_LIFECYCLE_ABI_VERSION);

  gk_order_lifecycle_state s = {DRAFT, 0, 0};

  /* Zero-quantity submit is rejected and the state is unchanged. */
  gk_order_lifecycle_result r = step(s, EV_SUBMIT, 0);
  CHECK(r.applied == 0);
  CHECK(r.next.status == DRAFT);

  /* Submit 100, accept. */
  r = step(s, EV_SUBMIT, 100);
  CHECK(r.applied == 1);
  CHECK(r.next.status == NEW);
  CHECK(r.next.orderQty == 100);
  s = r.next;

  r = step(s, EV_ACCEPT, 0);
  CHECK(r.applied == 1);
  CHECK(r.next.status == ACCEPTED);
  s = r.next;

  /* Overfill is rejected and the state is unchanged. */
  r = step(s, EV_FILL, 150);
  CHECK(r.applied == 0);
  CHECK(r.next.status == ACCEPTED);
  CHECK(r.next.filledQty == 0);

  /* Partial fill, then complete. */
  r = step(s, EV_FILL, 40);
  CHECK(r.applied == 1);
  CHECK(r.next.status == PARTIALLY_FILLED);
  CHECK(r.next.filledQty == 40);
  s = r.next;

  r = step(s, EV_FILL, 60);
  CHECK(r.applied == 1);
  CHECK(r.next.status == FILLED);
  CHECK(r.next.filledQty == 100);

  if (failures) {
    fprintf(stderr, "%d check(s) failed\n", failures);
    return 1;
  }
  printf("order_lifecycle native test: all checks passed\n");
  return 0;
}
