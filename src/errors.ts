// Where in a spec file an error is: 1-based line and column, plus the document path that was being
// validated (for example ["fields", "count", "max"]).
export interface SpecLocation {
  line: number;
  column: number;
}

export type SpecPath = (string | number)[];

// A spec error: the spec is invalid, or the reference interpreter hit a condition the spec must rule
// out (bounds, equal-priority conflict). Carries the rule id from docs/plan/09-generic-gate.md.
// When the spec was loaded from a file, the error also carries the source location of the offending
// node, and the message reads `<file>:<line>:<col>: [rule] detail`; otherwise `<file>: [rule] detail`.
export class SpecError extends Error {
  public line?: number;
  public column?: number;
  constructor(
    public file: string,
    public rule: string,
    // The message without the file, location and rule prefix.
    public detail: string,
    location?: SpecLocation,
    public path: SpecPath = [],
  ) {
    super(`${file}${location ? `:${location.line}:${location.column}` : ""}: [${rule}] ${detail}`);
    this.name = "SpecError";
    this.line = location?.line;
    this.column = location?.column;
  }
}
