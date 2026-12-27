#!/usr/bin/env bash
# Runs the command line, the MCP server and the Python package against a real instance.
#
#   IGLOO_INSTANCE=http://localhost:8080 IGLOO_TOKEN=igloo_… crates/igloo-cli/tests/e2e.sh
#
# The token needs the admin scope, and one connected bucket must be writable. Everything goes to a
# folder of its own, e2e-<time>/, in that bucket. Igloo never deletes files, so the folder stays.
#
# E2E_BUCKET   which bucket, by its name in Igloo (default: the first writable one)
# IGLOO        the program to test (default: a debug build)
# E2E_PYTHON   a Python with igloo-data and duckdb installed; without one, that part is skipped
set -euo pipefail

: "${IGLOO_INSTANCE:?set it to the address of an instance}"
: "${IGLOO_TOKEN:?set it to a token with the admin scope}"
export IGLOO_INSTANCE IGLOO_TOKEN

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
if [ -z "${IGLOO:-}" ]; then
  cargo build --quiet --manifest-path "$repo/Cargo.toml" -p igloo-cli
  IGLOO=$repo/target/debug/igloo
fi
if [ -n "${E2E_PYTHON:-}" ]; then
  E2E_PYTHON=$(command -v "$E2E_PYTHON")
elif [ -x "$repo/crates/igloo-python/.venv/bin/python" ]; then
  E2E_PYTHON=$repo/crates/igloo-python/.venv/bin/python
fi

work=$(mktemp -d)
export IGLOO_CONFIG_DIR=$work/config IGLOO_KEYCHAIN=0 IGLOO_DOWNLOAD_DIR=$work/mcp
name=e2e-$(date +%s)
cleanup() {
  "$IGLOO" forget "$name" --yes >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
cd "$work"

checks=0
step() { printf '\n== %s\n' "$1"; }
fail() {
  printf 'FAILED: %s\n' "$1" >&2
  exit 1
}
# has <text> <command…>: it works, and prints the text.
has() {
  local want=$1 got
  shift
  got=$("$@" 2>&1) || fail "$* failed: $got"
  [[ $got == *"$want"* ]] || fail "$* did not print \"$want\": $got"
  checks=$((checks + 1))
}
# refuses <text> <command…>: it fails, and says the text.
refuses() {
  local want=$1 got
  shift
  if got=$("$@" 2>&1); then fail "$* should have failed: $got"; fi
  [[ $got == *"$want"* ]] || fail "$* did not say \"$want\": $got"
  checks=$((checks + 1))
}
igloo() { "$IGLOO" "$@"; }

step "Who and where"
has "admin scope" igloo whoami
has "" igloo ls
if [ -z "${E2E_BUCKET:-}" ]; then
  E2E_BUCKET=$(igloo bucket ls | awk '/read and write/ { print $1; exit }')
  [ -n "$E2E_BUCKET" ] || fail "no bucket is writable"
fi
has "$E2E_BUCKET" igloo bucket ls
has "List files" igloo bucket check "$E2E_BUCKET"

step "A dataset, and uploads"
mkdir -p "data/a folder"
printf 'site,flow,code\na,1.5,01\nb,2,02\n' >data/may.csv
printf 'site,flow,code\na,3,03\nc,,04\n' >"data/a folder/june 100%.csv"
printf '# Flows\n\nMeasured by hand.\n' >README.md
# Over 64 MiB, so that it goes in parts.
head -c 70000000 /dev/urandom >big.bin
has "It is private" igloo add "$name" --bucket "$E2E_BUCKET" --folder "$name/" --title "End to end"
has "Uploaded 3 files" igloo put "$name" data README.md
has "Uploaded 1 file" igloo put "$name" big.bin --to large
refuses "--overwrite" igloo put "$name" README.md
has "Uploaded 1 file" igloo put "$name" README.md --overwrite

step "Reading"
has "data/a folder/june 100%.csv" igloo ls "$name" -r
has "large/" igloo ls "$name"
has "Measured by hand" igloo info "$name"
has "flow" igloo head "$name/data/may.csv" -n 1
refuses "no file" igloo get "$name" -f nope.csv
has "4 files saved" igloo get "$name" -o got
cmp big.bin got/large/big.bin
cmp "data/a folder/june 100%.csv" "got/data/a folder/june 100%.csv"
has "4 there already" igloo get "$name" -o got

step "SQL"
has "a,4.5" igloo query --csv "select site, sum(flow) as flow from \"$name\" group by site"
has "01" igloo query "select code from \"$name/data/may.csv\" order by code"
refuses "SELECT" igloo query "drop table \"$name\""
refuses "Datasets" igloo query "select * from no_such_dataset"

step "Private, shared and public"
page=$IGLOO_INSTANCE/$name/data/may.csv
[ "$(curl -s -o /dev/null -w '%{http_code}' "$page")" = 404 ] || fail "a private file is not private"
link=$(igloo share "$name" data/may.csv --days 1 --name e2e 2>/dev/null)
has "1 file saved" env -u IGLOO_TOKEN -u IGLOO_INSTANCE "$IGLOO" get "$link" -o shared
cmp data/may.csv shared/data/may.csv || cmp data/may.csv shared/may.csv
has "e2e" igloo share "$name" --list
id=$(igloo share "$name" --list --json | grep -o '"id": *"[^"]*"' | head -1 | cut -d'"' -f4)
has "Revoked" igloo share --revoke "$id"
refuses "" env -u IGLOO_TOKEN -u IGLOO_INSTANCE "$IGLOO" get "$link" -o revoked
has "Changed" igloo edit "$name" --public --tags e2e
curl -sfL "$page" | cmp - data/may.csv || fail "a public file cannot be fetched with curl"
checks=$((checks + 2))

step "MCP"
# One line per message, and the input stays open until the answers are there.
mcp() {
  {
    echo '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"e2e","version":"0"}}}'
    echo '{"jsonrpc":"2.0","method":"notifications/initialized"}'
    echo "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":$2}}"
    sleep 5
  } | igloo mcp
}
has "$name" mcp list_datasets '{}'
has "Measured by hand" mcp describe_dataset "{\"dataset\":\"$name\"}"
has "june 100%.csv" mcp list_files "{\"dataset\":\"$name\"}"
has "a | 1.5" mcp preview_file "{\"dataset\":\"$name\",\"path\":\"data/may.csv\"}"
has "4 row(s)" mcp query "{\"sql\":\"select * from \\\"$name\\\"\"}"
has "Saved" mcp download_file "{\"dataset\":\"$name\",\"path\":\"data/may.csv\"}"

if [ -n "${E2E_PYTHON:-}" ]; then
  step "Python"
  has "all good" "$E2E_PYTHON" - "$name" <<'PY'
import sys

import igloo

name = sys.argv[1]
table = igloo.load(name, columns=["site", "flow"])
assert table.num_rows == 4, table
assert igloo.load(name, files="data/*.csv")["code"].to_pylist() == ["01", "02"]
ds = igloo.dataset(name)
assert ds.public and ds.title == "End to end" and len(ds.files) == 4
assert "Measured by hand" in ds.readme
with ds.open("large/big.bin") as file:
    file.seek(69_999_990)
    assert file.read() == open("big.bin", "rb").read()[-10:]
total = igloo.query(f'select sum(flow) as flow from "{name}"')
assert total["flow"].to_pylist() == [6.5], total
assert any(found.name.endswith(name) for found in igloo.datasets())
assert ds.to_duckdb().aggregate("count(*)").fetchall() == [(4,)]
print("all good")
PY
else
  printf '\nPython: skipped, set E2E_PYTHON\n'
fi

step "Forgetting"
has "still in the bucket" igloo forget "$name" --yes
refuses "igloo:" igloo info "$name"
has "large/" igloo bucket browse "$E2E_BUCKET" "$name"

printf '\nAll %s checks passed. The files are still in %s, below %s/.\n' "$checks" "$E2E_BUCKET" "$name"
