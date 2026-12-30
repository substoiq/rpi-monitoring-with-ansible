#!/usr/bin/env bash
# Offline tests, no Raspberry Pi needed. Run on Linux or macOS with ansible:
#
#   ./tests/run-tests.sh
#
# Parts that need a program that is not installed (yamllint, ansible-lint,
# nginx, victoria-metrics, vmalert, vmagent, node) are skipped.
# KEEP=1 leaves the test server running, to look at the display page.
set -uo pipefail

cd "$(dirname "$0")/.." || exit 1
WORK="$(mktemp -d)"
PIDS=()
cleanup() {
    if [[ -n "${KEEP:-}" ]]; then
        echo "Display page: http://127.0.0.1:18080/ (stop: kill ${PIDS[*]:-})"
        return
    fi
    [[ ${#PIDS[@]} -eq 0 ]] || { kill "${PIDS[@]}"; wait "${PIDS[@]}"; } 2>/dev/null
    rm -rf "$WORK"
}
trap cleanup EXIT

PASS=0 FAIL=0 SKIP=0
ok()    { PASS=$((PASS + 1)); echo "  [PASS] $*"; }
bad()   { FAIL=$((FAIL + 1)); echo "  [FAIL] $*"; }
skip()  { SKIP=$((SKIP + 1)); echo "  [SKIP] $*"; }
check() { local name="$1"; shift; if "$@" >"$WORK/output" 2>&1; then ok "$name"; else bad "$name"; sed 's/^/         /' "$WORK/output" | tail -15; fi; }
find_program() { command -v "$1" || command -v "$1-prod"; }

echo "Ansible"
for playbook in site.yml history-export.yml history-import.yml; do
    check "syntax of $playbook" ansible-playbook -i inventory/example.yml "$playbook" --syntax-check
done
check "templates can be rendered" ansible-playbook -i tests/inventory.yml tests/render.yml -e @tests/settings.yml -e "out=$WORK"
for tool in yamllint ansible-lint; do
    if command -v "$tool" >/dev/null; then
        if [[ $tool == yamllint ]]; then check yamllint yamllint .; else check ansible-lint ansible-lint --offline -q; fi
    else skip "$tool"; fi
done

echo "Files"
check "config.json is valid" python3 -m json.tool "$WORK/config.json"
for dashboard in roles/grafana/files/dashboards/*.json; do
    check "$(basename "$dashboard") is valid" python3 -m json.tool "$dashboard"
done
if command -v node >/dev/null; then check "app.js syntax" node --check roles/web/files/display/app.js; else skip "app.js syntax"; fi

echo "Display dimmer"
mkdir -p "$WORK/light/panel"; echo 255 >"$WORK/light/panel/max_brightness"; echo 0 >"$WORK/light/panel/brightness"
mkfifo "$WORK/event0"; exec 9<>"$WORK/event0"
light_is() { for _ in $(seq 1 30); do [[ "$(cat "$WORK/light/panel/brightness")" == "$1" ]] && return; sleep 0.1; done; cat "$WORK/light/panel/brightness"; return 1; }
python3 roles/kiosk/files/display-dimmer.py --after 1 --bright 100 --dim 10 --backlight-root "$WORK/light" --inputs "$WORK/event*" >"$WORK/dimmer.log" 2>&1 &
DIMMER=$!
check "starts bright" light_is 255
check "dims without a touch" light_is 26
printf x >&9
check "a touch wakes it" light_is 255
check "dims again" light_is 26
kill "$DIMMER"; wait "$DIMMER" 2>/dev/null
check "bright again when it stops" light_is 255
check "display without adjustable light" python3 roles/kiosk/files/display-dimmer.py --after 1 --backlight-root "$WORK/none" --wait 0

VM="$(find_program victoria-metrics)"; VMALERT="$(find_program vmalert)"; VMAGENT="$(find_program vmagent)"
if [[ -n "$VMALERT" ]]; then check "alert rules" "$VMALERT" -dryRun -rule="$WORK/alerts.yml"; else skip "alert rules"; fi

wait_for() { for _ in $(seq 1 50); do curl -sf -o /dev/null "$1" && return; sleep 0.2; done; return 1; }
start_vm() { # <port> <folder>
    "$VM" -httpListenAddr="127.0.0.1:$1" -storageDataPath="$2" -retentionPeriod=30d -dedup.minScrapeInterval=1ms -search.latencyOffset=0s >"$2.log" 2>&1 &
    PIDS+=($!)
    wait_for "http://127.0.0.1:$1/health"
}
value() { # <port> <query>
    curl -s "http://127.0.0.1:$1/internal/force_flush" >/dev/null
    curl -sG "http://127.0.0.1:$1/api/v1/query" --data-urlencode "query=$2" --data-urlencode nocache=1 |
        python3 -c 'import json,sys; r=json.load(sys.stdin)["data"]["result"]; print(r[0]["value"][1] if r else "none")'
}
same() { [[ -n "$1" && "$1" != none && "$1" == "$2" ]] || { echo "'$1' is not '$2'"; return 1; }; }

if [[ -z "$VM" ]]; then
    skip "database, history and web server (victoria-metrics is not installed)"
else
    echo "Database and history"
    check "database starts" start_vm 18428 "$WORK/vm1"
    check "demo data" python3 tests/demo-data.py http://127.0.0.1:18428 ${PROBLEMS:+--problems}
    COUNT='sum(count_over_time({cluster!=""}[2d]))'
    BEFORE="$(value 18428 "$COUNT")"
    check "export" curl -sfG http://127.0.0.1:18428/api/v1/export/native --data-urlencode 'match[]={__name__!=""}' --data-urlencode start=0 -o "$WORK/history.native"
    check "second database starts" start_vm 18429 "$WORK/vm2"
    check "import" curl -sf -X POST -T "$WORK/history.native" http://127.0.0.1:18429/api/v1/import/native
    check "clear the query cache" curl -sf -X POST http://127.0.0.1:18429/internal/resetRollupResultCache
    check "imported history is complete ($BEFORE samples)" same "$BEFORE" "$(value 18429 "$COUNT")"
    curl -sf -X POST -T "$WORK/history.native" http://127.0.0.1:18429/api/v1/import/native
    check "importing twice does not double the history" same "$BEFORE" "$(value 18429 "$COUNT")"

    if ! command -v nginx >/dev/null; then skip "web server"; else
        echo "Web server"
        openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj /CN=monitor.test \
            -addext subjectAltName=DNS:monitor.test -keyout "$WORK/tls.key" -out "$WORK/tls.crt" 2>/dev/null
        chmod 755 "$WORK"
        mkdir "$WORK/display"; cp roles/web/files/display/* "$WORK/config.json" "$WORK/display/"
        sed -e 's/listen 80 /listen 18000 /; s/listen 443 /listen 18443 /; /\[::\]/d; s/127.0.0.1:8080/127.0.0.1:18080/; s/127.0.0.1:8428/127.0.0.1:18428/' \
            -e "s#/etc/nginx/tls/monitoring#$WORK/tls#; s#/etc/nginx/ingest-users#$WORK/ingest-users#; s#/var/www/monitoring-display#$WORK/display#" \
            "$WORK/monitoring.conf" >"$WORK/site.conf"
        # "http2 on" needs nginx 1.25; Raspberry Pi OS 13 has 1.26
        printf '%s\n' 1.25.1 "$(nginx -v 2>&1 | sed 's#.*/\([0-9.]*\).*#\1#')" | sort -VC || sed -i.bak '/http2 on/d' "$WORK/site.conf"
        echo "pid $WORK/nginx.pid; error_log $WORK/nginx.log; daemon off; events {} http { include $(nginx -V 2>&1 | sed -n 's/.*--conf-path=\([^ ]*\)nginx.conf.*/\1/p')mime.types; include $WORK/site.conf; }" >"$WORK/nginx.conf"
        check "configuration" nginx -t -c "$WORK/nginx.conf"
        nginx -c "$WORK/nginx.conf" >/dev/null 2>&1 & PIDS+=($!)
        check "display page" wait_for http://127.0.0.1:18080/
        status() { curl --noproxy '*' -s -o /dev/null -w '%{http_code}' --cacert "$WORK/tls.crt" --resolve monitor.test:18443:127.0.0.1 "$@"; }
        check "display can read metrics" same 200 "$(status 'http://127.0.0.1:18080/api/v1/query?query=1')"
        check "display cannot reach the rest of the database" same 404 "$(status http://127.0.0.1:18080/api/v1/export)"
        check "display cannot write" same 403 "$(status -X POST 'http://127.0.0.1:18080/api/v1/query?query=1')"
        check "sending metrics needs a password" same 401 "$(status -X POST https://monitor.test:18443/ingest/api/v1/write)"
        # 400: password accepted, but the test message is empty
        check "sending metrics with a password" same 400 "$(status -X POST -u "prod:$(cat "$WORK/local/ingest-prod.txt")" https://monitor.test:18443/ingest/api/v1/write)"
        if [[ -z "$VMAGENT" ]]; then skip "vmagent"; else
            # A cluster that claims to be dev, but logs in as prod
            cat >"$WORK/agent.yml" <<YAML
global: {scrape_interval: 1s, external_labels: {cluster: dev}}
scrape_configs: [{job_name: agent-test, static_configs: [{targets: ["127.0.0.1:18428"]}]}]
YAML
            printf %s "$(cat "$WORK/local/ingest-prod.txt")" >"$WORK/password"
            "$VMAGENT" -httpListenAddr=127.0.0.1:18430 -promscrape.config="$WORK/agent.yml" -remoteWrite.tmpDataPath="$WORK/agent" \
                -remoteWrite.url=https://127.0.0.1:18443/ingest/api/v1/write -remoteWrite.tlsServerName=monitor.test \
                -remoteWrite.tlsCAFile="$WORK/tls.crt" -remoteWrite.basicAuth.username=prod \
                -remoteWrite.basicAuth.passwordFile="$WORK/password" >"$WORK/agent.log" 2>&1 & PIDS+=($!)
            sleep 6
            check "metrics from vmagent arrive" same 1 "$(value 18428 'count(up{job="agent-test",cluster="prod"})')"
            check "a cluster cannot use the name of another one" same none-found "$(value 18428 'count(up{job="agent-test",cluster="dev"})')-found"
        fi
    fi
fi

echo
echo "$PASS passed, $FAIL failed, $SKIP skipped"
[[ $FAIL -eq 0 ]]
