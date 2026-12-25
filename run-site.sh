#!/usr/bin/env bash
# The `site` module (site/*.spec.ts) on the agent's own machine, as the cluster runner runs a module in its pod
# (OpenViCloud/titan-local-cluster:base/regression-runner/runner-configmap.yaml, run.sh): SITE-01 and SITE-02 need a
# client Cloudflare places in Vietnam, and the runner pod of the release environment goes out in Singapore.
# It makes <output dir>/work, copies site/*.ts and the lib/ files they import there flat (e2e/), writes the runner's
# Playwright config (list reporter, so runner.log reads as a pod's log for count-cases.py and check-screenshots.py),
# installs @playwright/test in work/ (nothing global), runs the specs, writes <output dir>/runner.log and copies
# work/results/*.png next to it, then names every UI case that passed with no <ID>-*.png (check-screenshots.py).
#
# Usage:  bash run-site.sh <output dir>
# Env:    SITE_URL, PORTAL_URL, API_URL, AUTH_URL (prd by default: site/site-env.ts) · SITE_LANDING_SHA (the commit of
#         OpenViCloud/titan-landing the environment's site image is built from; SITE-03 and SITE-27 fail without it) ·
#         REGRESSION_GREP (only the tests whose title matches, as the cluster runner) · gh signed in, for SITE-04, SITE-06,
#         SITE-08, SITE-16 and SITE-22.
# Exit:   Playwright's exit code (also the last line REGRESSION_EXIT=<rc>); 2 usage, no spec, an import not found
#         or the work folder not reachable; 3 npm install or the Chromium install failed.
# No `set -x`: the environment may carry tokens (gh's).
set -uo pipefail

if [ "$#" -ne 1 ]; then
  echo "Usage: $0 <output dir>" >&2
  exit 2
fi
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$1"
out="$(cd "$1" && pwd)"
work="$out/work"
# A rerun into the same output dir must not count the previous run's pictures or specs.
rm -rf "${work:?}/e2e" "${work:?}/results"
find "$out" -maxdepth 1 -type f -name '*.png' -delete
mkdir -p "$work/e2e" "$work/results"
export RESULTS_DIR="$work/results"

shopt -s nullglob
specs=("$here"/site/*.spec.ts)
if [ "${#specs[@]}" -eq 0 ]; then
  echo "NO_SPECS: no site/*.spec.ts" | tee "$out/runner.log"
  echo "REGRESSION_EXIT=2" | tee -a "$out/runner.log"
  exit 2
fi

# site/*.ts, then each ./<name> they import that lib/ holds (and what that file imports), flat as the runner loads them.
queue=("$here"/site/*.ts)
i=0
while [ "$i" -lt "${#queue[@]}" ]; do
  file="${queue[$i]}"
  i=$((i + 1))
  cp "$file" "$work/e2e/"
  for name in $(sed -nE "s/.*from ['\"]\.\/([A-Za-z0-9_.-]+)['\"].*/\1/p" "$file"); do
    if [ -f "$here/site/$name.ts" ] || [ -f "$work/e2e/$name.ts" ]; then
      continue
    fi
    if [ -f "$here/lib/$name.ts" ]; then
      case " ${queue[*]} " in *" $here/lib/$name.ts "*) ;; *) queue+=("$here/lib/$name.ts") ;; esac
      continue
    fi
    echo "IMPORT_NOT_FOUND: $(basename "$file") imports ./$name, in neither site/ nor lib/" | tee "$out/runner.log"
    echo "REGRESSION_EXIT=2" | tee -a "$out/runner.log"
    exit 2
  done
done

# The cluster runner's config (runner-configmap.yaml, playwright.config.ts): trace, video and failure screenshots off,
# the specs take theirs at safe points into RESULTS_DIR.
cat > "$work/playwright.config.ts" <<'CONFIG'
import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  outputDir: `${process.env.RESULTS_DIR}/test-output`,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: process.env.PORTAL_BASE_URL,
    headless: true,
    trace: 'off',
    video: 'off',
    screenshot: 'off',
    actionTimeout: 20_000,
    navigationTimeout: 45_000,
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
})
CONFIG

cd "$work" || exit 2
if [ ! -f package.json ]; then
  npm init -y >/dev/null
fi
# The cluster runner's version (runner-configmap.yaml pins the same).
if ! npm install --no-audit --no-fund --loglevel=error @playwright/test@1.62.1 >/dev/null 2>&1; then
  echo "NPM_INSTALL_FAILED" | tee "$out/runner.log"
  echo "REGRESSION_EXIT=3" | tee -a "$out/runner.log"
  exit 3
fi

# A Chromium this Playwright version already installed is used as it is; otherwise `playwright install chromium`
# downloads one (about 150 MB, into the user's Playwright cache, not into work/).
browser_present=yes
locations="$(npx playwright install --dry-run chromium 2>/dev/null | sed -nE 's/^[[:space:]]*Install location:[[:space:]]*(.*)$/\1/p')"
if [ -z "$locations" ]; then
  browser_present=no
fi
while IFS= read -r location; do
  if [ -n "$location" ] && [ ! -d "$location" ]; then
    browser_present=no
  fi
done <<< "$locations"
if [ "$browser_present" = no ]; then
  echo "Chromium for @playwright/test@1.62.1 not installed: npx playwright install chromium (downloads it)"
  if ! npx playwright install chromium; then
    echo "BROWSER_INSTALL_FAILED" | tee "$out/runner.log"
    echo "REGRESSION_EXIT=3" | tee -a "$out/runner.log"
    exit 3
  fi
fi

{
  echo "site: ${SITE_URL:-https://openvicloud.com (default)} portal: ${PORTAL_URL:-default} api: ${API_URL:-default} auth: ${AUTH_URL:-default} landing sha: ${SITE_LANDING_SHA:-unset} start: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "RUNNING ${#specs[@]} spec file(s)"
} | tee "$out/runner.log"
# REGRESSION_GREP as the cluster runner: only the tests whose title matches; unset or empty, every test runs.
grep_args=()
if [ -n "${REGRESSION_GREP:-}" ]; then
  grep_args=(--grep "$REGRESSION_GREP")
  echo "GREP $REGRESSION_GREP" | tee -a "$out/runner.log"
fi
npx playwright test ${grep_args[@]+"${grep_args[@]}"} 2>&1 | tee -a "$out/runner.log"
rc=${PIPESTATUS[0]}
echo "REGRESSION_EXIT=$rc" | tee -a "$out/runner.log"

shots=0
for png in "$work/results"/*.png; do
  cp "$png" "$out/"
  shots=$((shots + 1))
done
echo "screenshots: $shots file(s) copied to $out"
# A missing screenshot does not change the exit status: the report counts that case NOT COVERED.
python3 "$here/check-screenshots.py" "$here/site" "$out" "$out/runner.log" | tee "$out/screenshots.txt"
exit "$rc"
