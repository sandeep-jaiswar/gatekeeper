// T0 spike: Node-API addon over the Lean-compiled order-lifecycle library. Not the production binding.
//
// step(state, event, qty) -> { applied: boolean, next: { status, filledQty, orderQty } }
//   state: { status: number, filledQty: number, orderQty: number }
//   event: index into the spec's event list (Submit=0, Accept=1, Fill=2, Cancel=3, Reject=4)
#include <node_api.h>
#include <stdint.h>
#include <stdio.h>

#include "gk_order_lifecycle.h"

#define NAPI_CALL(env, call)                                              \
  do {                                                                    \
    if ((call) != napi_ok) {                                              \
      napi_throw_error((env), NULL, "N-API call failed: " #call);         \
      return NULL;                                                        \
    }                                                                     \
  } while (0)

static int read_int(napi_env env, napi_value obj, const char *name, int64_t *out) {
  napi_value v;
  if (napi_get_named_property(env, obj, name, &v) != napi_ok) return 0;
  return napi_get_value_int64(env, v, out) == napi_ok;
}

static napi_value make_state(napi_env env, const gk_order_lifecycle_state *s) {
  napi_value obj, v;
  napi_create_object(env, &obj);
  napi_create_int64(env, s->status, &v);
  napi_set_named_property(env, obj, "status", v);
  napi_create_int64(env, (int64_t)s->filledQty, &v);
  napi_set_named_property(env, obj, "filledQty", v);
  napi_create_int64(env, (int64_t)s->orderQty, &v);
  napi_set_named_property(env, obj, "orderQty", v);
  return obj;
}

static napi_value Step(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  NAPI_CALL(env, napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
  if (argc != 3) {
    napi_throw_error(env, NULL, "step(state, event, qty) takes three arguments");
    return NULL;
  }

  int64_t status, filled, order, event, qty;
  if (!read_int(env, argv[0], "status", &status) || !read_int(env, argv[0], "filledQty", &filled) ||
      !read_int(env, argv[0], "orderQty", &order)) {
    napi_throw_error(env, NULL, "state must have numeric status, filledQty and orderQty");
    return NULL;
  }
  NAPI_CALL(env, napi_get_value_int64(env, argv[1], &event));
  NAPI_CALL(env, napi_get_value_int64(env, argv[2], &qty));

  gk_order_lifecycle_state in = {(uint8_t)status, (uint64_t)filled, (uint64_t)order};
  gk_order_lifecycle_result out = gk_order_lifecycle_step(in, (uint8_t)event, (uint64_t)qty);

  napi_value result, applied;
  NAPI_CALL(env, napi_create_object(env, &result));
  NAPI_CALL(env, napi_get_boolean(env, out.applied != 0, &applied));
  NAPI_CALL(env, napi_set_named_property(env, result, "applied", applied));
  NAPI_CALL(env, napi_set_named_property(env, result, "next", make_state(env, &out.next)));
  return result;
}

static napi_value Init(napi_env env, napi_value exports) {
  gk_order_lifecycle_init();

  napi_value fn;
  NAPI_CALL(env, napi_create_function(env, "step", NAPI_AUTO_LENGTH, Step, NULL, &fn));
  NAPI_CALL(env, napi_set_named_property(env, exports, "step", fn));
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
