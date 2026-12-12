// Machine-readable and CI-annotation renderings of a spec error (`gatekeeper validate --format json|github`).
import { SpecError, SpecPath } from "./errors.js";

export type OutputFormat = "text" | "json" | "github";
export const OUTPUT_FORMATS: OutputFormat[] = ["text", "json", "github"];

export interface Diagnostic {
  severity: "error";
  file: string;
  // 1-based; null when the error has no source position.
  line: number | null;
  column: number | null;
  rule: string;
  message: string;
  // Document path such as "transitions[0].when", or "" for the whole document.
  path: string;
}

export function pathText(path: SpecPath): string {
  return path.reduce<string>((s, seg) => (typeof seg === "number" ? `${s}[${seg}]` : s ? `${s}.${seg}` : seg), "");
}

export function diagnosticOf(e: SpecError): Diagnostic {
  return {
    severity: "error",
    file: e.file,
    line: e.line ?? null,
    column: e.column ?? null,
    rule: e.rule,
    message: e.detail,
    path: pathText(e.path),
  };
}

const escapeData = (s: string): string => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escapeProp = (s: string): string => escapeData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");

// A GitHub Actions workflow command: `::error file=..,line=..,col=..,title=..::message`.
export function githubAnnotation(d: Diagnostic): string {
  const props = [`file=${escapeProp(d.file)}`];
  if (d.line !== null) props.push(`line=${d.line}`);
  if (d.column !== null) props.push(`col=${d.column}`);
  props.push(`title=${escapeProp(`gatekeeper [${d.rule}]`)}`);
  return `::error ${props.join(",")}::${escapeData(d.message)}`;
}
