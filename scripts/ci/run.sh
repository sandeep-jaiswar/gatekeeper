#!/usr/bin/env bash
# The engine of the GitHub Action (action.yml), usable from any CI: runs the chosen Gatekeeper steps for each
# spec, writes the reports, records one line per step in <report-dir>/steps.tsv for scripts/ci/summary.mjs, and
# exits with the first non-zero Gatekeeper exit code after everything has run (so the reports always exist).
#
# Environment (all optional except GK_SPECS):
#   GK_SPECS          spec files, one per line or space separated
#   GK_STEPS          validate,check,prove,test,report   (default validate,check)
#   GK_LEAN_DIR       the Lean project for prove and test        (default gatekeeper/lean)
#   GK_NATIVE_DIR     where `gatekeeper lean` writes the C shim   (default gatekeeper/native)
#   GK_SUT / GK_HTTP  the adapter command or HTTP config for test
#   GK_TRACES         trace directory for test and report
#   GK_COUNT, GK_LENGTH, GK_SEED, GK_MIN_COVERAGE, GK_TEST_ARGS
#   GK_REPORT_DIR     (default gatekeeper-reports)
#   GK_FORMATS        junit,json,html (default all)
set -u

specs="${GK_SPECS:-}"
steps="$(printf '%s' "${GK_STEPS:-validate,check}" | tr -d ' ')"
lean_dir="${GK_LEAN_DIR:-gatekeeper/lean}"
native_dir="${GK_NATIVE_DIR:-gatekeeper/native}"
report_dir="${GK_REPORT_DIR:-gatekeeper-reports}"
formats=",$(printf '%s' "${GK_FORMATS:-junit,json,html}" | tr -d ' '),"
min_cov="${GK_MIN_COVERAGE:-1}"

[ -n "$specs" ] || { echo "no spec given (GK_SPECS)" >&2; exit 4; }
mkdir -p "$report_dir"
: > "$report_dir/steps.tsv"

first_code=0
has_step() { case ",$steps," in *",$1,"*) return 0 ;; *) return 1 ;; esac; }

# Runs one named step, records its exit code, keeps going.
run_step() {
  local spec="$1" name="$2"; shift 2
  echo "::group::$name $spec"
  "$@"
  local code=$?
  echo "::endgroup::"
  printf '%s\t%s\t%s\n' "$spec" "$name" "$code" >> "$report_dir/steps.tsv"
  if [ "$code" -ne 0 ]; then
    echo "::error title=gatekeeper $name failed::$spec: exit code $code"
    [ "$first_code" -eq 0 ] && first_code=$code
  fi
  return $code
}

# --junit/--json/--html arguments for the formats asked for, with a file prefix.
report_args() {
  local prefix="$1"
  case "$formats" in *,junit,*) printf -- '--junit\n%s\n' "$report_dir/$prefix.junit.xml" ;; esac
  case "$formats" in *,json,*) printf -- '--json\n%s\n' "$report_dir/$prefix.json" ;; esac
  case "$formats" in *,html,*) printf -- '--html\n%s\n' "$report_dir/$prefix.html" ;; esac
}

for spec in $specs; do
  name="$(basename "$spec")"; name="${name%.yaml}"; name="${name%.yml}"

  has_step validate && { run_step "$spec" validate gatekeeper validate "$spec" || continue; }
  has_step check && run_step "$spec" check gatekeeper check "$spec"

  if has_step prove; then
    ir="$report_dir/$name.ir.json"
    if run_step "$spec" prove-generate sh -c 'gatekeeper ir "$1" --out "$2" && gatekeeper lean "$2" --out "$3" --native "$4" --no-prove' _ "$spec" "$ir" "$lean_dir" "$native_dir"; then
      run_step "$spec" prove sh -c 'cd "$1" && lake build' _ "$lean_dir"
    fi
  fi

  if has_step test; then
    mapfile -t rargs < <(report_args "$name.test")
    targs=("$spec")
    if [ -n "${GK_HTTP:-}" ]; then targs+=(--http "$GK_HTTP"); elif [ -n "${GK_SUT:-}" ]; then targs+=(--sut "$GK_SUT"); fi
    targs+=(--lean "$lean_dir" --count "${GK_COUNT:-200}" --length "${GK_LENGTH:-20}" --seed "${GK_SEED:-42}" --min-coverage "$min_cov")
    [ -n "${GK_TRACES:-}" ] && targs+=(--traces "$GK_TRACES")
    targs+=("${rargs[@]}" --save-counterexamples "$report_dir/counterexamples")
    # GK_TEST_ARGS is split on spaces on purpose: it is a list of extra flags.
    # shellcheck disable=SC2206
    [ -n "${GK_TEST_ARGS:-}" ] && targs+=($GK_TEST_ARGS)
    run_step "$spec" test gatekeeper test "${targs[@]}"
  fi

  if has_step report; then
    if [ -z "${GK_TRACES:-}" ]; then
      echo "::error title=gatekeeper report::the traces input is required for the report step"
      printf '%s\t%s\t%s\n' "$spec" report 4 >> "$report_dir/steps.tsv"
      [ "$first_code" -eq 0 ] && first_code=4
    else
      mapfile -t rargs < <(report_args "$name.report")
      run_step "$spec" report gatekeeper report "$spec" --traces "$GK_TRACES" --min-coverage "$min_cov" "${rargs[@]}"
    fi
  fi
done

[ -n "${GITHUB_OUTPUT:-}" ] && echo "exit-code=$first_code" >> "$GITHUB_OUTPUT"
exit "$first_code"
