#!/usr/bin/env bash
# DoD end-to-end check: PullDeck container manages a sibling container built from fixtures/demo-app.
set -uo pipefail

BASE="${BASE:-http://127.0.0.1:18787/api/v1}"
PASS=0; FAIL=0
ok()   { echo "PASS  $1  $2"; PASS=$((PASS+1)); }
bad()  { echo "FAIL  $1  $2"; FAIL=$((FAIL+1)); }

TOKEN=$(curl -s -X POST "$BASE/auth/login" -H 'content-type: application/json' \
  -d '{"username":"admin","password":"testpass123"}' | grep -o '"token":"[^"]*"' | cut -d'"' -f4)
[ -n "$TOKEN" ] && ok "login" "token=${TOKEN:0:10}..." || { bad "login" "no token"; exit 1; }

APP=$(curl -s -X POST "$BASE/apps" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{
  "name":"Demo App","slug":"demo-app","environment":"dev",
  "repoUrl":"/fixtures/demo-app","branch":"master",
  "imageRepo":"pulldeck/dod-demo","imageTagTemplate":"{sha8}",
  "containerPort":8080,"portMode":"auto",
  "env":{"APP_ENV":"${var:APP_ENV}","DEMO_SECRET":"${secret:DEMO_SECRET}"},
  "volumes":[],
  "build":{"mode":"build","dockerfile":"Dockerfile","context":".","args":{}},
  "healthCheck":{"type":"http","path":"/health","expectStatusMin":200,"expectStatusMax":399,"intervalMs":500,"timeoutMs":3000,"retries":20,"startPeriodMs":0},
  "domains":[],"restartPolicy":"unless-stopped","keepImageVersions":3,
  "autoPull":{"enabled":false,"intervalSeconds":120,"webhook":{"enabled":false}},
  "enabled":true }')
APP_ID=$(echo "$APP" | grep -o '"id":"app_[^"]*"' | head -1 | cut -d'"' -f4)
[ -n "$APP_ID" ] && ok "create app" "$APP_ID" || { bad "create app" "$(echo "$APP" | head -c 300)"; exit 1; }

curl -s -X PUT "$BASE/config/variables" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"key":"APP_ENV","value":"dod-e2e","scope":{"level":"global"}}' >/dev/null
curl -s -X PUT "$BASE/config/secrets" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"key":"DEMO_SECRET","value":"s3cr3t-dod","scope":{"level":"global"}}' >/dev/null

DEP=$(curl -s -X POST "$BASE/apps/$APP_ID/deploy" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"rebuild":false,"skipHealthcheck":false}')
DEP_ID=$(echo "$DEP" | grep -o '"deploymentId":"dep_[^"]*"' | cut -d'"' -f4)
[ -n "$DEP_ID" ] && ok "deploy accepted" "$DEP_ID" || { bad "deploy accepted" "$(echo "$DEP" | head -c 300)"; exit 1; }

STATE=""; PORT=""; DIGEST=""; COMMIT=""
for i in $(seq 1 120); do
  D=$(curl -s "$BASE/deployments/$DEP_ID" -H "authorization: Bearer $TOKEN")
  STATE=$(echo "$D" | grep -o '"state":"[^"]*"' | head -1 | cut -d'"' -f4)
  case "$STATE" in success|failed|rolled_back|cancelled) break ;; esac
  sleep 2
done
echo "final state: $STATE"
if [ "$STATE" != "success" ]; then
  echo "$D" | head -c 1500; echo
  bad "deploy success" "state=$STATE"
else
  ok "deploy success" "state=$STATE"
fi

D=$(curl -s "$BASE/deployments/$DEP_ID" -H "authorization: Bearer $TOKEN")
PORT=$(echo "$D" | grep -o '"hostPort":[0-9]*' | head -1 | cut -d: -f2)
DIGEST=$(echo "$D" | grep -o '"digest":"[^"]*"' | head -1 | cut -d'"' -f4)
COMMIT=$(echo "$D" | grep -o '"commit":"[^"]*"' | head -1 | cut -d'"' -f4)
[ -n "$PORT" ] && ok "host port allocated" "port=$PORT" || bad "host port allocated" "none"
[ -n "$DIGEST" ] && ok "digest recorded" "$DIGEST" || bad "digest recorded" "none"

# sibling container exists, running, labelled, with env + log quota
NAME=$(docker ps --filter "label=pulldeck.app=$APP_ID" --format '{{.Names}}' | head -1)
[ -n "$NAME" ] && ok "sibling container running" "$NAME" || bad "sibling container running" "not found"
if [ -n "$NAME" ]; then
  ENV=$(docker inspect "$NAME" --format '{{range .Config.Env}}{{println .}}{{end}}')
  echo "$ENV" | grep -q '^APP_ENV=dod-e2e$' && ok "env var injected" "APP_ENV=dod-e2e" || bad "env var injected" "$(echo "$ENV" | grep APP_ENV)"
  echo "$ENV" | grep -q '^DEMO_SECRET=s3cr3t-dod$' && ok "secret injected" "DEMO_SECRET" || bad "secret injected" "missing"
  LOGCFG=$(docker inspect "$NAME" --format '{{json .HostConfig.LogConfig}}')
  echo "$LOGCFG" | grep -q 'max-size' && ok "log quota" "$LOGCFG" || bad "log quota" "$LOGCFG"
  RESTART=$(docker inspect "$NAME" --format '{{.HostConfig.RestartPolicy.Name}}')
  [ "$RESTART" = "unless-stopped" ] && ok "restart policy" "$RESTART" || bad "restart policy" "$RESTART"
fi

# published port reachable from the HOST (what the DoD probeHost must see)
if [ -n "$PORT" ]; then
  CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 4 "http://127.0.0.1:$PORT/health")
  [ "$CODE" = "200" ] && ok "published port reachable from host" "http 200 on :$PORT" || bad "published port reachable from host" "http $CODE"
  # and from inside the pulldeck container via host.docker.internal (the DoD probe path)
  INNER=$(docker exec pulldeck-dod node -e "fetch('http://host.docker.internal:$PORT/health').then(r=>console.log(r.status)).catch(e=>console.log('ERR '+e.message))" 2>&1 | tail -1)
  [ "$INNER" = "200" ] && ok "probeHost path from inside container" "host.docker.internal:$PORT -> 200" || bad "probeHost path from inside container" "$INNER"
fi

# daemon-side container list (through docker.sock) shows it
LIST=$(curl -s "$BASE/containers?all=true" -H "authorization: Bearer $TOKEN")
echo "$LIST" | grep -q "\"name\":\"$NAME\"" && ok "container visible via API" "$NAME" || bad "container visible via API" "not in list"

# second deploy (redeploy) replaces the container
DEP2=$(curl -s -X POST "$BASE/apps/$APP_ID/deploy" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"rebuild":false,"skipHealthcheck":false}')
DEP2_ID=$(echo "$DEP2" | grep -o '"deploymentId":"dep_[^"]*"' | cut -d'"' -f4)
STATE2=""
for i in $(seq 1 120); do
  D2=$(curl -s "$BASE/deployments/$DEP2_ID" -H "authorization: Bearer $TOKEN")
  STATE2=$(echo "$D2" | grep -o '"state":"[^"]*"' | head -1 | cut -d'"' -f4)
  case "$STATE2" in success|failed|rolled_back|cancelled) break ;; esac
  sleep 2
done
[ "$STATE2" = "success" ] && ok "redeploy success" "$STATE2" || bad "redeploy success" "$STATE2"
COUNT=$(docker ps -a --filter "label=pulldeck.app=$APP_ID" --format '{{.Names}}' | wc -l)
[ "$COUNT" = "1" ] && ok "old container removed" "1 container remains" || bad "old container removed" "count=$COUNT"

echo
echo "RESULT: $PASS passed, $FAIL failed"
[ "$FAIL" = "0" ]
