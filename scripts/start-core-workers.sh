#!/usr/bin/env bash
set -euo pipefail

COUNT="${1:-3}"
if ! [[ "$COUNT" =~ ^[0-9]+$ ]] || (( 10#$COUNT < 2 || 10#$COUNT > 15 )); then
  echo "Gebruik: sudo bash scripts/start-core-workers.sh 2-15" >&2
  exit 1
fi
COUNT=$((10#$COUNT))
if [[ "$(id -u)" -ne 0 ]]; then
  echo "Gebruik sudo of voer uit als root." >&2
  exit 1
fi
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
PM2_USER="bendemenpos"
PM2_HOME="/var/lib/bendemenpos/.pm2"
if ! id "$PM2_USER" >/dev/null 2>&1 || [[ ! -d "$PM2_HOME" ]]; then
  echo "Productie-PM2-account of PM2_HOME ontbreekt; niets gestart." >&2
  exit 1
fi
run_pm2() { sudo -u "$PM2_USER" -H env PM2_HOME="$PM2_HOME" BDMPOS_VPS_WORKERS="$COUNT" pm2 "$@"; }

# Never start a second pool accidentally. Stop/scale an existing pool only
# after verifying that its active checkout mutation has been acknowledged.
EXISTING="$(run_pm2 jlist | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{const p=JSON.parse(s);console.log(p.filter(x=>/^bdmpos-core-(write|read-[0-9]+)$/.test(x.name)).length)})')"
if (( EXISTING > 0 )); then
  echo "Er bestaan al $EXISTING Core-workerprocessen. Geen dubbele pool gestart." >&2
  exit 1
fi
AVAILABLE_KB="$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)"
NEEDED_KB=$(( (COUNT*512+1024)*1024 ))
if (( AVAILABLE_KB < NEEDED_KB )); then
  echo "Onvoldoende beschikbaar RAM: minimaal $((NEEDED_KB/1024)) MiB vereist voor $COUNT workers plus 1 GiB reserve." >&2
  exit 1
fi
echo "Controleer lokale wachtrij en rechtstreekse WordPress-verbinding..."
sudo -u "$PM2_USER" -H env NODE_ENV=production BDMPOS_WORKER_LANE=read node scripts/core-vps-worker.cjs --check
# PM2 versions differ in their handling of .cjs ecosystem filenames.
# Materialize the exported configuration as JSON, with absolute script paths.
CONFIG="$(mktemp --suffix=.json /tmp/bdmpos-workers.XXXXXXXX)"
trap 'rm -f -- "$CONFIG"' EXIT
BDMPOS_VPS_WORKERS="$COUNT" node -e '
  const path = require("node:path");
  const config = require(process.argv[1]);
  for (const app of config.apps) app.script = path.resolve(app.cwd, app.script);
  process.stdout.write(JSON.stringify(config));
' "$ROOT/ecosystem.core-workers.cjs" > "$CONFIG"
chown "$PM2_USER" "$CONFIG"
chmod 600 "$CONFIG"

# Older versions could register the configuration itself as an application.
# Delete only that exact script, not other PM2 applications or real workers.
MISLAUNCHED="$(run_pm2 jlist | node -e '
  const target=process.argv[1];let s="";
  process.stdin.on("data",c=>s+=c);
  process.stdin.on("end",()=>{
    for(const p of JSON.parse(s)) if(p.pm2_env?.pm_exec_path===target && !/^bdmpos-core-(write|read-[0-9]+)$/.test(p.name)) {
      if(Number.isInteger(p.pm_id)) console.log(p.pm_id);
    }
  });
' "$ROOT/ecosystem.core-workers.cjs")"
if [[ -n "$MISLAUNCHED" ]]; then
  while IFS= read -r process_id; do
    echo "Verwijder verkeerd gestart configuratieproces (PM2-id $process_id)."
    run_pm2 delete "$process_id"
  done <<< "$MISLAUNCHED"
fi
echo "Start $COUNT workers: 1 schrijfworker en $((COUNT-1)) leesworkers."
run_pm2 start "$CONFIG"

# Do not report success or persist a wrongly registered or incomplete pool.
run_pm2 jlist | node -e '
  const expected = require(process.argv[1]).apps;
  let s="";
  process.stdin.on("data",c=>s+=c);
  process.stdin.on("end",()=>{
    const processes=JSON.parse(s);
    for(const app of expected) {
      const matches=processes.filter(p=>p.name===app.name && p.pm2_env?.pm_exec_path===app.script);
      if(matches.length!==1 || matches[0].pm2_env?.status!=="online") {
        console.error("Worker niet correct online: "+app.name);
        process.exitCode=1;
      }
    }
  });
' "$CONFIG"
run_pm2 save
run_pm2 status
