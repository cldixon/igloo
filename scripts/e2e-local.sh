#!/usr/bin/env bash
# The `igloo` command, the Python package and the MCP server against a real instance, bucket and AT
# Protocol network, all on this machine. See crates/igloo-cli/tests/README.md.
#
#   scripts/e2e-local.sh           everything below
#   scripts/e2e-local.sh --more    and then the cargo tests in crates/igloo-cli/tests/e2e.rs
#
# IGLOO_E2E_PYTHON=0 leaves out Python, IGLOO_E2E_WEB=0 the build of the instance's pages.
# Fails as soon as something is not as expected, and stops everything it started.
set -euo pipefail

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
more=0
case "${1:-}" in
  "") ;;
  --more) more=1 ;;
  *) echo "usage: scripts/e2e-local.sh [--more]" >&2; exit 2 ;;
esac

for tool in bun node cargo jq; do
  command -v "$tool" >/dev/null || { echo "this needs $tool on PATH" >&2; exit 1; }
done
python=${IGLOO_E2E_PYTHON:-1}
if [[ $python != 0 ]]; then
  command -v uv >/dev/null || { echo "this needs uv, or IGLOO_E2E_PYTHON=0" >&2; exit 1; }
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/igloo-e2e.XXXXXX")
stack_pid=
passed=0
skipped=0
step="setting up"

finish() {
  local code=$?
  trap - EXIT INT TERM
  if [[ -n $stack_pid ]] && kill -0 "$stack_pid" 2>/dev/null; then
    kill "$stack_pid" 2>/dev/null || true
    wait "$stack_pid" 2>/dev/null || true
  fi
  if [[ $code != 0 ]]; then
    echo >&2
    echo "FAILED while: $step (exit code $code)" >&2
    [[ -s $work/last.out ]] && { echo "--- last output" >&2; tail -n 40 "$work/last.out" >&2; }
    [[ -s $work/stack.log ]] && { echo "--- the stack's log" >&2; tail -n 30 "$work/stack.log" >&2; }
  fi
  rm -rf "$work"
  exit "$code"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

begin() { step=$1; }
ok() { passed=$((passed + 1)); echo "ok    $step"; }
skip() { skipped=$((skipped + 1)); echo "skip  $step: $1"; }
fail() { echo "$step: $1" >&2; exit 1; }
# contains <text>: the last output has it.
contains() { grep -qF -- "$1" "$work/last.out" || fail "expected to read: $1"; }
# is <jq expression>: true of the last standard output.
is() { jq -e "$1" "$work/last.json" >/dev/null || fail "not true: $1"; }

# --- Building

echo "building…"
[[ -d $repo/node_modules && -d $repo/instance/node_modules ]] || (cd "$repo" && bun install --frozen-lockfile)
if [[ ${IGLOO_E2E_WEB:-1} != 0 ]]; then
  bun run --cwd "$repo/instance" build >"$work/last.out" 2>&1
fi
(cd "$repo" && cargo build -p igloo-cli)
target=$(cd "$repo" && cargo metadata --format-version 1 --no-deps | jq -r .target_directory)
igloo=$target/debug/igloo
if [[ $python != 0 ]]; then
  # Kept between runs. Its own environment, as in the package's README.
  venv=$target/e2e-venv
  [[ -x $venv/bin/python ]] || uv venv --quiet "$venv"
  VIRTUAL_ENV=$venv uv pip install --quiet "maturin>=1.9,<2" pyarrow duckdb
  (cd "$repo/crates/igloo-python" && VIRTUAL_ENV=$venv "$venv/bin/maturin" develop --quiet)
fi

# --- The stack

begin "starting the stack"
(cd "$repo" && exec bun scripts/e2e-stack.ts "$work/stack.env") </dev/null >"$work/stack.log" 2>&1 &
stack_pid=$!
for _ in $(seq 1 1200); do
  grep -q '^STACK_READY=' "$work/stack.env" 2>/dev/null && break
  kill -0 "$stack_pid" 2>/dev/null || fail "it stopped"
  sleep 0.1
done
grep -q '^STACK_READY=' "$work/stack.env" 2>/dev/null || fail "it took over two minutes"
# shellcheck disable=SC1091
source "$work/stack.env"
ok

export IGLOO_PLC_URL=$STACK_PLC_URL IGLOO_HANDLE_RESOLVER=$STACK_HANDLE_RESOLVER
export IGLOO_ALLOW_LOOPBACK=1 IGLOO_KEYCHAIN=0
# There is no main site here, and nothing but a search may mind.
export IGLOO_MAIN_SITE=http://127.0.0.1:1
export NO_PROXY=localhost,127.0.0.1 no_proxy=localhost,127.0.0.1
unset IGLOO_TOKEN IGLOO_INSTANCE IGLOO_ACCOUNT
export AWS_REGION=$STACK_S3_REGION AWS_EC2_METADATA_DISABLED=true

# as <who> <command…>: like a computer of their own, with its own sign-ins and cache.
as() {
  local who=$1
  shift
  mkdir -p "$work/$who"
  (cd "$work/$who" && IGLOO_CONFIG_DIR=$work/$who/config IGLOO_CACHE_DIR=$work/$who/cache "$@")
}
# Nothing may show the token, a password, or the signature of a link.
no_secrets() {
  local secret
  for secret in "$STACK_TOKEN" "$STACK_MEMBER_PASSWORD" "$STACK_MIRROR_SECRET" X-Amz-Signature; do
    ! grep -qF -- "$secret" "$work/last.out" || fail "it printed a secret"
  done
}
run() {
  local status=0
  as "$@" >"$work/last.json" 2>"$work/last.err" || status=$?
  cat "$work/last.json" "$work/last.err" >"$work/last.out"
  no_secrets
  return "$status"
}
# good <who> <igloo arguments…>, bad <who> <igloo arguments…>
good() { local who=$1; shift; run "$who" "$igloo" "$@" || fail "igloo $* failed"; }
bad() { local who=$1; shift; ! run "$who" "$igloo" "$@" || fail "igloo $* should have failed"; }

flows=$STACK_OWNER/flows
drafts=$STACK_OWNER/drafts
refused="$drafts: not found, or you do not have access"
data=$work/data
mkdir -p "$data/2026"
printf 'site,flow\nHoover,1.5\nPowell,2.5\n' >"$data/flows.csv"
# Over 64 KiB, so that it has partial-read data; random, so that no run finds it uploaded.
head -c 300000 /dev/urandom >"$data/2026/noise.bin"

# --- A public dataset

begin "log in to the instance with a token"
printf '%s\n' "$STACK_TOKEN" | good owner login --instance "$STACK_INSTANCE" --token-stdin
good owner whoami --check --json
is ".instances[0].who.owner == \"$STACK_OWNER_DID\""
ok

begin "a token does not go to an address from a record"
IGLOO_TOKEN=$STACK_TOKEN bad ci publish "$data" --as "$flows"
contains "IGLOO_INSTANCE"
ok

begin "publish a folder as version 1"
good owner publish "$data" --as "$flows" --title "Reservoir flows" --license CC0-1.0 --note First --json
is '.version == 1 and .private == false'
first=$(jq -r .pinned "$work/last.json")
ok

begin "info, without an account"
good reader info "$flows" --json
is '.dataset.title == "Reservoir flows" and .private == false and (.files | length) == 2'
is '.version.rows == 2 and .version.columns == [{"name":"site","type":"VARCHAR"},{"name":"flow","type":"DOUBLE"}]'
ok

begin "get, and compare every byte"
good reader get "$flows" -o copy
cmp "$data/flows.csv" "$work/reader/copy/flows.csv"
cmp "$data/2026/noise.bin" "$work/reader/copy/2026/noise.bin"
ok

begin "verify, here and at the location"
good reader verify copy
good reader verify "$flows" --remote
ok

begin "publish version 2, sending only the file that changed"
printf 'site,flow\nHoover,1.5\nPowell,2.5\nMead,3.5\n' >"$data/flows.csv"
size=$(wc -c <"$data/flows.csv" | tr -d ' ')
good owner publish "$data" --as "$flows" --dry-run --json
is '.summary.uploadFiles == 1 and .summary.reusedFiles == 1'
good owner publish "$data" --as "$flows" --note Second --json
is ".version == 2 and .sentBytes == $size"
good owner publish "$data" --as "$flows"
contains "Nothing changed since version 2"
ok

begin "log"
good reader log "$flows" --json
is '[.[].version] == [2, 1] and [.[].note] == ["Second", "First"]'
ok

begin "cat"
good reader cat "$flows" flows.csv
contains "Mead"
good reader cat "$first" flows.csv --json
[[ $(wc -l <"$work/last.json" | tr -d ' ') == 2 ]] || fail "the pinned name is not version 1"
ok

# --- A private dataset

begin "publish privately"
good owner publish "$data/flows.csv" --as "$drafts" --private --title Drafts --json
is '.version == 1 and .private == true'
ok

login() {
  printf '%s\n' "$3" | good "$1" login "$2" --password-stdin
}
begin "sign in as a member and as a stranger"
login member "$STACK_MEMBER" "$STACK_MEMBER_PASSWORD"
login stranger "$STACK_STRANGER" "$STACK_STRANGER_PASSWORD"
ok

begin "nobody is let in before it is shared"
bad member get "$drafts"
contains "$refused"
cp "$work/last.out" "$work/refusal"
bad reader get "$drafts"
cmp "$work/refusal" "$work/last.out"
ok

begin "share, and get as the member"
good owner share "$drafts" "$STACK_MEMBER"
good owner members "$drafts"
contains "$STACK_MEMBER"
good member get "$drafts" -o private
cmp "$data/flows.csv" "$work/member/private/flows.csv"
good member verify private
ok

begin "a new private version is sent with a token alone"
printf 'note\nhello\n' >"$work/note.csv"
good owner publish "$data/flows.csv" "$work/note.csv" --as "$drafts" --json
is '.version == 2 and .private == true and .sentBytes == 11'
ok

# --- Python and MCP, as the same people, with the sign-ins the command saved

in_python() { local who=$1; shift; run "$who" "$venv/bin/python" -W error -c "$@"; }
load='
import sys, duckdb, igloo
dataset = igloo.dataset(sys.argv[1])
con = duckdb.connect()
flows = igloo.load(sys.argv[1], files="flows.csv")
con.register("flows", flows)
[(rows, total)] = con.sql("SELECT count(*), sum(flow) FROM flows").fetchall()
assert (rows, total) == (3, 7.5), (rows, total)
assert dataset.private is (sys.argv[2] == "private"), dataset.private
print(flows.schema.metadata[b"igloo.pinned"].decode())
'
if [[ $python != 0 ]]; then
  begin "Python: load the public dataset into DuckDB"
  in_python reader "$load" "$flows" public || fail "it failed"
  contains "$STACK_OWNER_DID/flows@sha256:"
  ok
  begin "Python: load the private dataset into DuckDB as the member"
  in_python member "$load" "$drafts" private || fail "it failed"
  contains "$STACK_OWNER_DID/drafts@sha256:"
  ok
  begin "Python: refuse the stranger"
  ! in_python stranger "$load" "$drafts" private || fail "it should have failed"
  contains "igloo.NotFound: $refused"
  ok
fi

mcp() { local who=$1; shift; run "$who" bun "$repo/scripts/mcp-call.ts" "$1" "$igloo" mcp; }
begin "MCP: describe and preview, public and private"
calls() { jq -nc --arg name "$1" '[["describe", {$name}], ["preview", {$name, path: "flows.csv"}]]'; }
mcp reader "$(calls "$flows")" || fail "it failed"
contains "access: public"
contains "Mead | 3.5"
mcp member "$(calls "$drafts")" || fail "it failed"
contains "access: private"
contains "Mead | 3.5"
! mcp stranger "$(calls "$drafts")" || fail "it should have failed"
contains "$refused"
ok

begin "MCP: publish and share as the owner"
mkdir "$work/agent"
printf 'n\n%s\n' "$RANDOM" >"$work/agent/n.csv"
agent=$(jq -nc --arg dir "$work/agent" --arg as "$STACK_OWNER/agent" --arg who "$STACK_MEMBER" \
  '[["publish", {$dir, $as, private: true}], ["share", {name: $as, handles: [$who]}]]')
mcp owner "$agent" || fail "it failed"
contains "as a private dataset"
contains "$STACK_MEMBER"
good member cat "$STACK_OWNER/agent" n.csv
ok

# --- Taking access away

begin "unshare: the member and the stranger are refused alike"
good owner unshare "$drafts" "$STACK_MEMBER"
bad member get "$drafts" -o later
contains "$refused"
cp "$work/last.out" "$work/refusal"
bad stranger get "$drafts" -o later
cmp "$work/refusal" "$work/last.out"
# Not even an exact version, which is still in the member's cache.
bad member get "$drafts@1" -o later
contains "$refused"
ok

# --- The same bytes from somewhere else

begin "mirror to a second bucket"
export AWS_ACCESS_KEY_ID=$STACK_MIRROR_KEY_ID AWS_SECRET_ACCESS_KEY=$STACK_MIRROR_SECRET
mirror=(mirror "$flows" --to "s3://$STACK_MIRROR_BUCKET/copy" --endpoint "$STACK_S3_ENDPOINT"
  --public-url "$STACK_MIRROR_URL/copy")
good owner "${mirror[@]}"
contains "Copied 2 files"
ok

# Instances older than spec section 10 do not know the next few.
old="does not know how to do this yet"
begin "announce the mirror, and read from it"
if run owner "$igloo" "${mirror[@]}" --add-location; then
  contains "2 files already there"
  good reader locations "$flows" --json
  is ".locations | any(.url == \"$STACK_MIRROR_URL/copy\")"
  good reader verify "$flows" --remote --json
  is '(.locations | length) == 2 and all(.locations[]; .goodFiles == 2)'
  good owner locations "$flows" --remove "$STACK_MIRROR_URL/copy" --json
  is '.locations | length == 1'
  bad owner locations "$flows" --remove "$STACK_INSTANCE"
  ok
elif grep -qF "$old" "$work/last.out"; then
  skip "this instance has no POST /locations"
else
  fail "it failed"
fi

begin "edit the title without a new version"
if run owner "$igloo" edit "$flows" --title "Flows, again" --tag water; then
  good reader info "$flows" --json
  is '.dataset.title == "Flows, again" and .dataset.license == "CC0-1.0" and .version.version == 2'
  ok
elif grep -qF "$old" "$work/last.out"; then
  skip "this instance has no POST /metadata"
else
  fail "it failed"
fi

begin "the history of a private dataset with a token alone"
if run owner "$igloo" log "$drafts" --json; then
  is '[.[].version] == [2, 1]'
  ok
else
  contains "$refused"
  skip "this instance has no GET /versions"
fi

begin "publish files that are in the bucket already"
export AWS_ACCESS_KEY_ID=$STACK_BUCKET_KEY_ID AWS_SECRET_ACCESS_KEY=$STACK_BUCKET_SECRET
# A mirror into the instance's own bucket is a handy way to get plain files in there.
good owner mirror "$flows" --to "s3://$STACK_BUCKET/exports" --endpoint "$STACK_S3_ENDPOINT"
good owner publish "s3://$STACK_BUCKET/exports/igloo/v1/blobs" --as "$STACK_OWNER/in-place" \
  --endpoint "$STACK_S3_ENDPOINT" --json
is '.version == 1'
good reader get "$STACK_OWNER/in-place"
good reader verify in-place
export AWS_ACCESS_KEY_ID=$STACK_MIRROR_KEY_ID AWS_SECRET_ACCESS_KEY=$STACK_MIRROR_SECRET
bad owner publish "s3://$STACK_MIRROR_BUCKET/copy/igloo/v1/blobs" --as "$STACK_OWNER/elsewhere" \
  --endpoint "$STACK_S3_ENDPOINT"
ok

if [[ $more == 1 ]]; then
  begin "the cargo tests"
  (cd "$repo" && IGLOO_E2E=1 IGLOO_E2E_INSTANCE=$STACK_INSTANCE IGLOO_E2E_TOKEN=$STACK_TOKEN \
    IGLOO_E2E_OWNER=$STACK_OWNER IGLOO_E2E_MEMBER=$STACK_MEMBER \
    IGLOO_E2E_MEMBER_PASSWORD=$STACK_MEMBER_PASSWORD IGLOO_E2E_BUCKET=s3://$STACK_BUCKET \
    IGLOO_E2E_S3_ENDPOINT=$STACK_S3_ENDPOINT IGLOO_MAIN_SITE='' \
    AWS_ACCESS_KEY_ID=$STACK_BUCKET_KEY_ID AWS_SECRET_ACCESS_KEY=$STACK_BUCKET_SECRET \
    cargo test -p igloo-cli --test e2e) >"$work/last.out" 2>&1
  ok
fi

step="cleaning up"
echo
echo "PASSED: $passed steps, $skipped skipped"
