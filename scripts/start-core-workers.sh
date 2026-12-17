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
echo "Start $COUNT workers: 1 schrijfworker en $((COUNT-1)) leesworkers."
run_pm2 start ecosystem.core-workers.cjs
run_pm2 save
run_pm2 status
