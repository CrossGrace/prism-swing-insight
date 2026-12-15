#!/usr/bin/env bash
set -euo pipefail

API_USAGE_TEST_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
API_USAGE_TEST_DIR="$(mktemp -d "${TMPDIR:-/tmp}/api-usage-restart.XXXXXX")"
trap 'rm -rf -- "$API_USAGE_TEST_DIR"' EXIT
chmod 700 "$API_USAGE_TEST_DIR"

PRISM_STORAGE_ROOT="$API_USAGE_TEST_DIR" node "$API_USAGE_TEST_ROOT/tests/api-usage-restart-writer.mjs"
PRISM_STORAGE_ROOT="$API_USAGE_TEST_DIR" node "$API_USAGE_TEST_ROOT/tests/api-usage-restart-reader.mjs"
