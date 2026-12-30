#!/usr/bin/env bash
# Typechecks every module as the runner loads it: the module's *.ts and lib/*.ts copied flat into one folder, then
# `tsc --noEmit --strict`. Playwright strips the types without checking them, so a wrong name or a missing import of a
# spec otherwise shows only when a release runs it. CI runs it on each pull request and push to main.
#
# Usage:  bash typecheck.sh [module ...]     (no module: every folder with a *.spec.ts)
# Needs Node and npm; installs typescript, @types/node and the runner's @playwright/test into a temporary folder.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

cd "$work" || exit 2
npm init -y >/dev/null
# @playwright/test: the version the runner pins (OpenViCloud/titan-local-cluster:base/regression-runner/runner-configmap.yaml).
if ! npm install --no-audit --no-fund --loglevel=error typescript@5 @types/node@22 @playwright/test@1.62.1 >/dev/null; then
  echo "TYPECHECK_RESULT=ERROR npm install failed"
  exit 2
fi

modules=("$@")
if [ "${#modules[@]}" -eq 0 ]; then
  # a nested module (cli/edge) is one folder deeper; run-module.sh loads it without its parent's files
  for spec in "$here"/*/*.spec.ts "$here"/*/*/*.spec.ts; do
    dir="$(dirname "$spec")"
    modules+=("${dir#"$here"/}")
  done
  mapfile -t modules < <(printf '%s\n' "${modules[@]}" | sort -u)
fi

failed=()
for module in "${modules[@]}"; do
  rm -rf "$work/m" && mkdir "$work/m"
  cp "$here"/lib/*.ts "$here/$module"/*.ts "$work/m/"
  ln -s "$work/node_modules" "$work/m/node_modules"
  if (cd "$work/m" && "$work/node_modules/.bin/tsc" --noEmit --strict --target es2022 --module nodenext \
      --moduleResolution nodenext --skipLibCheck --types node ./*.ts); then
    echo "ok $module"
  else
    echo "FAIL $module"
    failed+=("$module")
  fi
done

if [ "${#failed[@]}" -gt 0 ]; then
  echo "TYPECHECK_RESULT=FAIL ${failed[*]}"
  exit 1
fi
echo "TYPECHECK_RESULT=OK ${#modules[@]} module(s)"
