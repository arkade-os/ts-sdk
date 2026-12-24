#!/usr/bin/env bash
# Per-package regtest controller.
#
# Each package shares the regtest submodule at ./regtest but uses its own
# .env.regtest override (packages/<pkg>/.env.regtest). This script wires the
# right override file into the regtest Node CLI via --env.
#
# `sdk-executor` is a second profile of the sdk package: the executor daemon
# renews coins by wall-clock time, so its stack runs seconds-typed timelocks.
#
# `swap-rfq` is a second PROFILE of the swap package, not a fourth package: same
# sources and same setup waiter, but `.env.regtest.rfq` and the RFQ e2e files
# only. It exists because the two swap corridors need opposite arkd timelock
# types — see that file's header. The profiles share ports, so only one stack
# can be up at a time.
#
# The FILENAME picks the profile: `test/e2e/rfq*.test.ts` runs on the
# seconds-typed stack, everything else on the block-typed one (see the swap
# package's `test:integration` / `test:integration:rfq` scripts). The default is
# the block stack, so a new seconds-typed suite that forgets the prefix fails on
# a server it cannot quote against — name it `rfq*`.
#
# Usage: scripts/regtest.sh <sdk|sdk-executor|swap|swap-rfq|spellbook|bankroll> <up|down|reset|setup|test|cycle|groups> [test file...]
#   up     – start with the package's .env.regtest (no clean: run reset first to switch packages)
#   down   – stop the stack (preserves data)
#   reset  – clean (remove containers, volumes)
#   setup  – run the package's test/setup waiter
#   test   – run the package's vitest e2e suite or selected files (assumes stack is up)
#   cycle  – reset + up + setup + test (full integration run)
#   groups – sdk only: run each CI group in turn, on a fresh stack per group
#
# `cycle` runs every e2e file in ONE vitest process against ONE long-lived stack.
# CI never does that — it splits the suite into groups, each with its own stack —
# and the shared arkd is what makes a whole-suite run flaky: server config a test
# mutates (fees, signer rotation) outlives it and breaks later files. Prefer
# `groups` for a full local run; keep `cycle` for a quick single-stack pass.

set -euo pipefail

ROOT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
REGTEST_DIR="$ROOT_DIR/regtest"

usage() {
  echo "Usage: $0 <sdk|sdk-executor|swap|swap-rfq|spellbook|bankroll> <up|down|reset|setup|test|cycle|groups> [test file...]" >&2
  exit 1
}

if [ "$#" -lt 2 ]; then
  usage
fi

PKG="$1"
CMD="$2"
shift 2
if [ "${1:-}" = "--" ]; then
  shift
fi
TEST_FILES=("$@")

# A profile resolves to a package directory plus an env-file suffix; a plain
# package name is the profile with no suffix.
case "$PKG" in
  sdk|swap|spellbook|bankroll) PKG_DIR="$PKG"; ENV_SUFFIX="" ;;
  swap-rfq) PKG_DIR="swap"; ENV_SUFFIX=".rfq" ;;
  sdk-executor) PKG_DIR="sdk"; ENV_SUFFIX=".executor" ;;
  *) usage ;;
esac

ENV_FILE="$ROOT_DIR/packages/$PKG_DIR/.env.regtest$ENV_SUFFIX"
if [ ! -f "$ENV_FILE" ]; then
  echo "Missing env file: $ENV_FILE" >&2
  exit 1
fi

# The package e2e suites + setup waiter invoke `node regtest/regtest.mjs ...`
# with a path relative to the package directory (their cwd under `pnpm -C`).
# The submodule itself lives at the repo root, so expose it inside the package
# via a symlink (git-ignored, recreated idempotently on every run) so that the
# relative path resolves regardless of the package the controller targets.
ln -sfn "$REGTEST_DIR" "$ROOT_DIR/packages/$PKG_DIR/regtest"

cmd_up() {
  node "$REGTEST_DIR/regtest.mjs" start --env "$ENV_FILE"
}

cmd_down() {
  node "$REGTEST_DIR/regtest.mjs" stop --env "$ENV_FILE"
}

cmd_reset() {
  node "$REGTEST_DIR/regtest.mjs" clean --env "$ENV_FILE"
}

cmd_setup() {
  case "$PKG_DIR" in
    sdk)
      pnpm -C "$ROOT_DIR/packages/sdk" exec node test/setup.mjs
      ;;
    swap)
      pnpm -C "$ROOT_DIR/packages/swap" exec node test/e2e/setup.mjs
      ;;
    spellbook|bankroll)
      pnpm -C "$ROOT_DIR/packages/$PKG_DIR" exec node test/e2e/setup.mjs
      ;;
  esac
}

cmd_test() {
  case "$PKG" in
    sdk|sdk-executor)
      if [ "${#TEST_FILES[@]}" -gt 0 ]; then
        ARK_ENV=docker pnpm -C "$ROOT_DIR/packages/sdk" exec vitest run "${TEST_FILES[@]}"
      elif [ "$PKG" = "sdk-executor" ]; then
        local files
        files=$(node "$ROOT_DIR/scripts/e2e-groups.mjs" sdk-executor | cut -f2)
        : "${files:?no sdk-executor group in the CI matrix}"
        # shellcheck disable=SC2086
        ARK_ENV=docker pnpm -C "$ROOT_DIR/packages/sdk" exec vitest run $files
      else
        ARK_ENV=docker pnpm -C "$ROOT_DIR/packages/sdk" run test:integration
      fi
      ;;
    swap)
      if [ "${#TEST_FILES[@]}" -gt 0 ]; then
        pnpm -C "$ROOT_DIR/packages/swap" exec vitest run "${TEST_FILES[@]}"
      else
        pnpm -C "$ROOT_DIR/packages/swap" run test:integration
      fi
      ;;
    swap-rfq)
      if [ "${#TEST_FILES[@]}" -gt 0 ]; then
        pnpm -C "$ROOT_DIR/packages/swap" exec vitest run "${TEST_FILES[@]}"
      else
        pnpm -C "$ROOT_DIR/packages/swap" run test:integration:rfq
      fi
      ;;
    spellbook|bankroll)
      if [ "${#TEST_FILES[@]}" -gt 0 ]; then
        pnpm -C "$ROOT_DIR/packages/$PKG_DIR" exec vitest run "${TEST_FILES[@]}"
      else
        pnpm -C "$ROOT_DIR/packages/$PKG_DIR" run test:integration
      fi
      ;;
  esac
}

# Run each CI group on its own fresh stack, mirroring the integration matrix.
# Keeps going after a failing group so one bad group does not hide the rest;
# exits non-zero if any failed.
cmd_groups() {
  if [ "$PKG" != "sdk" ]; then
    echo "groups: only defined for sdk" >&2
    exit 1
  fi
  # Read the list before looping so a discovery failure is fatal: piped straight
  # into `while`, a non-zero exit would yield no lines and report a vacuous pass.
  local groups
  if ! groups=$(node "$ROOT_DIR/scripts/e2e-groups.mjs"); then
    echo "groups: could not read the e2e groups from the CI matrix" >&2
    exit 1
  fi
  local failed=()
  while IFS=$'\t' read -r name files; do
    [ -n "$name" ] || continue
    echo "=== e2e group: $name ==="
    # Testing the stack steps as a condition exempts them from `set -e`, which
    # would otherwise abort the whole run on one bad bring-up and hide every
    # later group — the opposite of what this command is for.
    if ! { cmd_reset && cmd_up && cmd_setup; }; then
      echo "=== group $name: FAIL (stack setup) ===" >&2
      failed+=("$name")
      continue
    fi
    # $files is a deliberate word-split file list.
    # shellcheck disable=SC2086
    if ARK_ENV=docker pnpm -C "$ROOT_DIR/packages/sdk" exec vitest run $files; then
      echo "=== group $name: PASS ==="
    else
      echo "=== group $name: FAIL ===" >&2
      failed+=("$name")
    fi
  done <<< "$groups"
  if [ "${#failed[@]}" -gt 0 ]; then
    echo "failed groups: ${failed[*]}" >&2
    exit 1
  fi
}

case "$CMD" in
  up)     cmd_up ;;
  down)   cmd_down ;;
  reset)  cmd_reset ;;
  setup)  cmd_setup ;;
  test)   cmd_test ;;
  groups) cmd_groups ;;
  cycle)
    cmd_reset
    cmd_up
    cmd_setup
    cmd_test
    ;;
  *) usage ;;
esac
