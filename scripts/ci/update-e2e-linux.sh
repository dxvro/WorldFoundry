#!/usr/bin/env bash
# End-to-end update test on the Ubuntu VM of the runner (systemd, root).
#
# Flow: install a test package 0.x.y, start a fake GitHub with signed test releases and trigger the update through the
# web interface API. Checked: success, rejection of a tampered package, rejection of a forged request by the root
# updater itself, folder permissions and the rollback on a broken version.
#
# The test packages carry a marker (tools/update-test.json) that is only built in this CI. It allows the local
# update source and the throwaway key; packages from release.yml have neither.
set -euo pipefail

cd "$(dirname "$0")/../.."
ROOT="$PWD"
WORK="$(mktemp -d)"
API_PORT=4599
APP_PORT=3917
API="http://127.0.0.1:$API_PORT"
BASE="http://127.0.0.1:$APP_PORT"
KEY="$WORK/ci-private.pem"
PUB="$WORK/ci-public.pem"
REPO="ci/test"
GH="$WORK/gh"
FAKE_PID=""

log() { printf '\n=== %s\n' "$*"; }
fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

# the address for signing in does not belong in a public log
show_tailscale_log() { sed 's#https://login\.tailscale\.com/[^[:space:]]*#<address>#g' "$WORK/tailscale.log"; }
dump() {
  printf '\n--- Diagnostics ---\n'
  sudo journalctl -u worldfoundry -u worldfoundry-update -u worldfoundry-tailscale --no-pager -n 120 2>/dev/null || true
  sudo cat /var/lib/worldfoundry-update/status.json 2>/dev/null || true
  sudo tail -n 60 /var/lib/worldfoundry-update/updater.log 2>/dev/null || true
  [ ! -f "$WORK/tailscale.log" ] || show_tailscale_log
  ls -la /var/lib/worldfoundry-update /var/lib/worldfoundry-update/request 2>/dev/null || true
}
cleanup() {
  code=$?
  [ "$code" -eq 0 ] || dump
  [ -z "$FAKE_PID" ] || kill "$FAKE_PID" 2>/dev/null || true
  sudo /opt/worldfoundry/uninstall.sh --purge --yes >/dev/null 2>&1 || true
  exit "$code"
}
trap cleanup EXIT

TOKEN=""
call() { curl -fsS -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' "$@"; }
state() { call "$BASE/api/system/update"; }
wait_for() { # <description> <seconds> <command ...>
  local what="$1" seconds="$2"
  shift 2
  for _ in $(seq 1 "$seconds"); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  fail "Timeout: $what"
}
health_version() { curl -fsS -H "Authorization: Bearer $TOKEN" "$BASE/api/health" | jq -er '.version'; }
is_version() { [ "$(health_version 2>/dev/null)" = "$1" ]; }
phase_is() { [ "$(state | jq -r '.phase')" = "$1" ]; }
history_is() { [ "$(state | jq -r '.history[0].result')" = "$1" ]; }

VERSION="$(node -p "require('./packages/backend/package.json').version")"
bump() { node -e "const [a,b,c]=process.argv[1].split('.');console.log(a+'.'+b+'.'+(Number(c)+Number(process.argv[2])))" "$VERSION" "$1"; }
NEXT="$(bump 1)"
BROKEN="$(bump 2)"
EVIL="$(bump 3)"

log "Building the throwaway key and test packages ($VERSION, $NEXT, $BROKEN)"
node scripts/update-keygen.mjs --out "$KEY" --pub-out "$PUB" >/dev/null
build() { # <version> <output> [--no-archive]
  node scripts/package.mjs --target linux-x64 --skip-build --skip-smoke --out "$WORK/$2" --version-override "$1" \
    --test-update-api "$API" --test-update-key "$PUB" "${@:3}" >/dev/null
}
build "$VERSION" pkg-a
build "$NEXT" pkg-b
build "$BROKEN" pkg-c --no-archive
test -f "$WORK/pkg-a/linux-x64/tools/update-test.json"

# Version "broken": the application does not start (the service fails, the health check fails)
mkdir -p "$WORK/broken"
cp -a "$WORK/pkg-c/linux-x64" "$WORK/broken/worldfoundry-$BROKEN-linux-x64"
printf '\nthrow new Error("CI: deliberately broken version");\n' >>"$WORK/broken/worldfoundry-$BROKEN-linux-x64/app/backend/dist/index.js"
tar -czf "$WORK/worldfoundry-$BROKEN-linux-x64.tar.gz" -C "$WORK/broken" "worldfoundry-$BROKEN-linux-x64"

release() { # <version> <package file>
  mkdir -p "$GH/v$1"
  cp "$2" "$GH/v$1/"
  node scripts/ci/release-fixture.mjs --dir "$GH/v$1" --key "$KEY" --pub "$PUB"
}
mkdir -p "$GH"
node scripts/ci/fake-github.mjs --dir "$GH" --port "$API_PORT" --repo "$REPO" >"$WORK/fake-github.log" 2>&1 &
FAKE_PID=$!

log "Installation of $VERSION"
mkdir -p "$WORK/extract-a"
tar -xzf "$WORK/pkg-a/worldfoundry-$VERSION-linux-x64.tar.gz" -C "$WORK/extract-a"
sudo "$WORK/extract-a/worldfoundry-$VERSION-linux-x64/install.sh" --port "$APP_PORT"
printf "UPDATE_REPO='%s'\nUPDATE_API_BASE='%s'\n" "$REPO" "$API" | sudo tee -a /etc/worldfoundry/worldfoundry.env >/dev/null
sudo systemctl restart worldfoundry
TOKEN="$(sudo sed -n "s/^AUTH_TOKEN='\(.*\)'$/\1/p" /etc/worldfoundry/worldfoundry.env)"
wait_for "Start of $VERSION" 60 is_version "$VERSION"
systemctl is-active worldfoundry worldfoundry-update.path

log "Permissions: the application may only request, not decide by itself"
test "$(state | jq -r '.installMode')" = "service"
test "$(sudo stat -c '%U:%G %a' /var/lib/worldfoundry-update)" = "root:root 755"
test "$(sudo stat -c '%U:%G %a' /var/lib/worldfoundry-update/work)" = "root:root 700"
sudo -u worldfoundry touch /var/lib/worldfoundry-update/request/probe && sudo -u worldfoundry rm /var/lib/worldfoundry-update/request/probe
if sudo -u worldfoundry sh -c 'echo x > /var/lib/worldfoundry-update/status.json' 2>/dev/null; then fail "The application must not write status.json."; fi
if sudo -u worldfoundry sh -c 'echo x > /opt/worldfoundry/VERSION' 2>/dev/null; then fail "The application must not modify /opt/worldfoundry."; fi

log "Forged request (unsigned): the root updater rejects it itself"
FORGED="worldfoundry-$NEXT-linux-x64.tar.gz"
sudo -u worldfoundry sh -c "cd /var/lib/worldfoundry-update/request && echo evil > '$FORGED' && echo '$(printf '0%.0s' $(seq 1 64))  $FORGED' > SHA256SUMS.txt && echo 'AAAA' > SHA256SUMS.txt.sig && printf '{\"schema\":1,\"id\":\"forged-0001\",\"version\":\"$NEXT\",\"from\":\"$VERSION\",\"assetName\":\"$FORGED\",\"requestedAt\":1}' > request.json.tmp && mv request.json.tmp request.json"
wait_for "Rejection of the forged request" 60 sh -c "sudo jq -e '.id==\"forged-0001\" and .state==\"failed\"' /var/lib/worldfoundry-update/status.json"
sudo jq -r '.message' /var/lib/worldfoundry-update/status.json | grep -qi 'signature'
test "$(cat /opt/worldfoundry/VERSION)" = "$VERSION"
test -z "$(sudo ls /var/lib/worldfoundry-update/request)"

log "Tampered package: the application rejects it, nothing is installed"
cp "$WORK/pkg-b/worldfoundry-$NEXT-linux-x64.tar.gz" "$WORK/worldfoundry-$EVIL-linux-x64.tar.gz"
mkdir -p "$GH/v$EVIL"
cp "$WORK/worldfoundry-$EVIL-linux-x64.tar.gz" "$GH/v$EVIL/"
node scripts/ci/release-fixture.mjs --dir "$GH/v$EVIL" --key "$KEY" --pub "$PUB"
printf 'tampered' >>"$GH/v$EVIL/worldfoundry-$EVIL-linux-x64.tar.gz"
call -X POST "$BASE/api/system/update/check" | jq -e ".updateAvailable == true and .latest.version == \"$EVIL\"" >/dev/null
call -X POST "$BASE/api/system/update/apply" -d '{"confirm":true,"countdownSeconds":0}' >/dev/null
wait_for "Rejection of the tampered package" 60 phase_is failed
state | jq -r '.error' | grep -qiE 'checksum|Pr.fsumme'
test "$(cat /opt/worldfoundry/VERSION)" = "$VERSION"
call -X POST "$BASE/api/system/update/dismiss" >/dev/null
rm -rf "$GH/v$EVIL"

log "Update to $NEXT"
release "$NEXT" "$WORK/pkg-b/worldfoundry-$NEXT-linux-x64.tar.gz"
call -X POST "$BASE/api/system/update/check" | jq -e ".updateAvailable == true and .latest.version == \"$NEXT\" and .canApply == true" >/dev/null
call -X POST "$BASE/api/system/update/apply" -d '{"confirm":true,"countdownSeconds":0}' | jq -e '.phase == "downloading"' >/dev/null
wait_for "new version $NEXT" 300 is_version "$NEXT"
wait_for "entry in the update history" 90 history_is success
test "$(cat /opt/worldfoundry/VERSION)" = "$NEXT"
systemctl is-active worldfoundry worldfoundry-update.path
state | jq -e ".currentVersion == \"$NEXT\" and .updateAvailable == false" >/dev/null
call -X POST "$BASE/api/system/update/dismiss" >/dev/null

log "Rollback on the broken version $BROKEN"
release "$BROKEN" "$WORK/worldfoundry-$BROKEN-linux-x64.tar.gz"
call -X POST "$BASE/api/system/update/check" | jq -e ".latest.version == \"$BROKEN\" and .canApply == true" >/dev/null
call -X POST "$BASE/api/system/update/apply" -d '{"confirm":true,"countdownSeconds":0}' >/dev/null
wait_for "Rollback" 420 history_is rolled_back
wait_for "old version $NEXT is running again" 90 is_version "$NEXT"
test "$(cat /opt/worldfoundry/VERSION)" = "$NEXT"
systemctl is-active worldfoundry worldfoundry-update.path
state | jq -r '.history[0].message' | grep -q "$NEXT"

log "Tailscale: the helper refuses to set it up on request"
systemctl is-active worldfoundry-tailscale.path
UPDATE_ROOT=/var/lib/worldfoundry-update
request_tailscale() { # <fields after the id>
  sudo -u worldfoundry sh -c "cd $UPDATE_ROOT/request && printf '%s' '{\"schema\":1,\"id\":\"0b7f7c8e-1111-4222-8333-444455556666\",$1}' > t.tmp && mv t.tmp tailscale.json"
  wait_for "Removal of the request" 30 sudo test ! -e "$UPDATE_ROOT/request/tailscale.json"
  wait_for "End of the helper" 60 sh -c 'test "$(systemctl show -p ActiveState --value worldfoundry-tailscale.service)" = inactive'
}
request_tailscale '"action":"setup"'
sudo test ! -e "$UPDATE_ROOT/tailscale-status.json"
if command -v tailscale >/dev/null; then fail "A request must not install Tailscale."; fi
tailscale_state() { call "$BASE/api/system/tailscale"; }
tailscale_is() { tailscale_state | jq -e "$1"; }
tailscale_is '.status == "missing" and .setup.command == "sudo worldfoundry setup-tailscale"' >/dev/null

log "Tailscale: the command in the terminal installs the real Tailscale"
code=0
sudo worldfoundry setup-tailscale --ssh || code=$?
test "$code" -eq 2
# The runner never signs in: the command waits for that until it is ended the way Ctrl+C does. `timeout` is only the
# emergency brake.
sudo timeout --preserve-status --signal=INT --kill-after=90 300 worldfoundry setup-tailscale >"$WORK/tailscale.log" 2>&1 &
SETUP_PID=$!
wait_for "Address for signing in" 280 grep -q 'https://login\.tailscale\.com/' "$WORK/tailscale.log"
# [t]: the pattern must not match the command line that carries it
sudo pkill -INT -f '[t]ailscale-setup.mjs setup'
code=0
wait "$SETUP_PID" || code=$?
show_tailscale_log
test "$code" -eq 130
grep -q 'was withdrawn' "$WORK/tailscale.log"
# nobody can finish that sign-in any more, and the restarted service asks for no new one by itself
for _ in $(seq 1 10); do
  status="$(sudo -u worldfoundry tailscale status --json --peers=false)"
  jq -e '.BackendState == "NeedsLogin" and (.AuthURL // "") == ""' <<<"$status" >/dev/null || fail "A sign-in is still open."
  sleep 1
done
tailscale_state | jq '{status, version}'
tailscale_is '.status == "signed-out"' >/dev/null
prefs="$(sudo tailscale debug prefs)"
jq -e '(.OperatorUser // "") == ""' <<<"$prefs" >/dev/null
test -z "$(sudo find /run -maxdepth 1 -name 'worldfoundry-tailscale-*')"

log "Tailscale: the helper still answers requests for the public link"
request_tailscale '"action":"funnel-off","httpsPort":443'
sudo jq -e '.state == "done"' "$UPDATE_ROOT/tailscale-status.json" >/dev/null
test "$(sudo stat -c '%U:%G %a' "$UPDATE_ROOT/tailscale-status.json")" = "root:worldfoundry 640"

log "Uninstall keeps the data"
sudo /opt/worldfoundry/uninstall.sh
test -d /var/lib/worldfoundry
test ! -e /opt/worldfoundry
test ! -e /var/lib/worldfoundry-update
test ! -e /etc/systemd/system/worldfoundry-update.path
test ! -e /etc/systemd/system/worldfoundry-tailscale.path
printf '\nUpdate test on Linux passed.\n'
