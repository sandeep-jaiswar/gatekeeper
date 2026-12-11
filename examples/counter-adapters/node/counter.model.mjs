// Written once by gatekeeper adapter. This file is yours: regenerating never overwrites it.
// The adapter between `gatekeeper test` and your implementation of the counter spec. Fill in the three
// methods by calling your production code; the protocol, JSON and value encoding are handled for you.
import { initialState } from "./counter.types.mjs";

export class CounterModel {
  /** @type {import("./counter.types.mjs").CounterState} */
  #state = initialState();

  /**
   * Arrange this state before a test case. Generated cases start from initialState(); hand-written traces may
   * start anywhere. For a service: load fixtures, seed a test database, or build an in-memory instance.
   * @param {import("./counter.types.mjs").CounterState} state
   */
  reset(state) {
    this.#state = { ...state };
  }

  /**
   * Run one event. Return true when it applied, false when your code rejected it (and left the state as it was).
   * @param {import("./counter.types.mjs").CounterEvent} event
   * @returns {boolean | Promise<boolean>}
   */
  apply(event) {
    switch (event.type) {
      case "Start": {
        // A real adapter calls the production code here; this example implements the counter inline.
        if (this.#state.phase !== "IDLE") return false;
        this.#state = { ...this.#state, phase: "RUNNING", armed: true };
        return true;
      }
      case "Tick": {
        const s = this.#state;
        if (event.by < 0 || event.by > 3 || s.phase !== "RUNNING" || s.count + event.by > 10) return false;
        const count = s.count + event.by;
        this.#state = { ...s, count, phase: count === 10 ? "DONE" : "RUNNING" };
        return true;
      }
      default:
        throw new Error(`unknown event ${event.type}`);
    }
  }

  /**
   * The current state, read back from your implementation.
   * @returns {import("./counter.types.mjs").CounterState}
   */
  snapshot() {
    return this.#state;
  }
}
