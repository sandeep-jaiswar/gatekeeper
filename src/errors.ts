// A spec error: the spec is invalid, or the reference interpreter hit a condition the spec must rule
// out (bounds, equal-priority conflict). Carries the rule id from docs/plan/09-generic-gate.md.
export class SpecError extends Error {
  constructor(
    public file: string,
    public rule: string,
    message: string,
  ) {
    super(`${file}: [${rule}] ${message}`);
    this.name = "SpecError";
  }
}
