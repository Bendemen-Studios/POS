#!/bin/bash
set -Eeuo pipefail

# Deploy main into the actual production PM2 checkout, not a staging copy.
APP_NAME="${POS_APP_NAME:-bendemen-pos}"
REQUESTED_DIR="${POS_APP_DIR:-}"
REQUESTED_PORT="${POS_APP_PORT:-}"
PM2_USER="${POS_PM2_USER:-bendemenpos}"
PM2_HOME_DIR="${POS_PM2_HOME:-/var/lib/bendemenpos/.pm2}"
BRANCH=main
PUBLIC_URL="${POS_PUBLIC_URL:-https://pos.bendemen.com/}"

if [ "$(id -u)" -ne 0 ]; then
  echo "Gebruik sudo bash deploy.sh."
  exit 1
fi
case "${1:-}" in
  --all)
    bash "$0" --backup
    bash "$0" --main
    exit 0 ;;
  --backup)
    export POS_APP_NAME=bendemen-pos-failover
    export POS_APP_PORT=3001
    export POS_PM2_HOME=/var/www/bendemen-pos-failover/.pm2
    export POS_PUBLIC_URL=http://127.0.0.1:3001/
    unset POS_APP_DIR ;;
  --main)
    export POS_APP_NAME=bendemen-pos
    export POS_APP_PORT=3000
    export POS_PM2_HOME=/var/lib/bendemenpos/.pm2
    export POS_PUBLIC_URL=https://pos.bendemen.com/
    unset POS_APP_DIR ;;
  "") ;;
  *) echo "Gebruik: sudo bash deploy.sh [--all|--main|--backup]"; exit 1 ;;
esac
# Re-read configuration after selecting the target.
APP_NAME="${POS_APP_NAME:-bendemen-pos}"
REQUESTED_DIR="${POS_APP_DIR:-}"
REQUESTED_PORT="${POS_APP_PORT:-}"
PM2_HOME_DIR="${POS_PM2_HOME:-/var/lib/bendemenpos/.pm2}"
PUBLIC_URL="${POS_PUBLIC_URL:-https://pos.bendemen.com/}"
for cmd in git npm node pm2 curl sudo; do
  command -v "$cmd" >/dev/null || { echo "$cmd ontbreekt"; exit 1; }
done

id "$PM2_USER" >/dev/null
test -S "$PM2_HOME_DIR/rpc.sock" || { echo "Productie-PM2 socket ontbreekt: $PM2_HOME_DIR"; exit 1; }
prod_pm2() {
  sudo -u "$PM2_USER" -H env PM2_HOME="$PM2_HOME_DIR" pm2 "$@"
}
# Only read process name, working directory and port; never print PM2 secrets.
PROCESS_INFO="$(prod_pm2 jlist | APP_NAME="$APP_NAME" node -e '
let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{
 const list=JSON.parse(s).filter(p=>p.name===process.env.APP_NAME);
 if(!list.length){console.error("PM2-proces niet gevonden: "+process.env.APP_NAME);process.exit(1)}
 const dirs=[...new Set(list.map(p=>p.pm2_env.pm_cwd))];
 const ports=[...new Set(list.map(p=>String((()=>{const a=p.pm2_env.args||[];const i=a.findIndex(x=>x==="-p"||x==="--port");return i>=0?a[i+1]:p.pm2_env.PORT||p.pm2_env.env?.PORT||3000})())))];
 if(dirs.length!==1||ports.length!==1||!dirs[0]){console.error("PM2-instellingen komen niet overeen");process.exit(1)}
 console.log(dirs[0]+"\t"+ports[0]);
});')"
IFS=$'\t' read -r APP_DIR APP_PORT <<< "$PROCESS_INFO"
if [ -n "$REQUESTED_DIR" ] && [ "$(realpath "$REQUESTED_DIR")" != "$(realpath "$APP_DIR")" ]; then
  echo "POS_APP_DIR wijkt af van actieve PM2-map: $APP_DIR"
  exit 1
fi
if [ -n "$REQUESTED_PORT" ] && [ "$REQUESTED_PORT" != "$APP_PORT" ]; then
  echo "POS_APP_PORT wijkt af van actieve PM2-poort: $APP_PORT"
  exit 1
fi
cd "$APP_DIR"
git config --global --add safe.directory "$(pwd -P)"
if [ "$(realpath "$(git rev-parse --show-toplevel)")" != "$(pwd -P)" ]; then
  echo "PM2-map is niet de hoofdmap van de POS-repository"
  exit 1
fi
case "$(git remote get-url origin)" in
  https://github.com/Bendemen-Studios/POS|https://github.com/Bendemen-Studios/POS.git|git@github.com:Bendemen-Studios/POS.git|ssh://git@github.com/Bendemen-Studios/POS.git) ;;
  *) echo "Origin is niet Bendemen-Studios/POS; afgebroken."; exit 1 ;;
esac
if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "Lokale broncodewijzigingen aanwezig; deployment afgebroken om ze te bewaren."
  exit 1
fi
echo "Productie-PM2 ($PM2_USER / $PM2_HOME_DIR): $APP_NAME | map: $APP_DIR | poort: $APP_PORT"
OLD_COMMIT="$(git rev-parse HEAD)"
git fetch --prune origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
TARGET="$(git rev-parse "origin/$BRANCH")"
echo "Build van $OLD_COMMIT naar $TARGET"

# Keep private .env files, lockfile, database and all unrelated files untouched.
# Stop before changing dependencies, source or .next; old static assets are kept.
STATIC_BACKUP="$(mktemp -d)"
trap 'rm -rf "$STATIC_BACKUP"' EXIT
if [ -d .next/static ]; then cp -a .next/static/. "$STATIC_BACKUP/"; fi
prod_pm2 stop "$APP_NAME"
git reset --hard "$TARGET"

install_deps() {
  if [ -f package-lock.json ]; then
    npm ci --include=dev --include=optional --no-audit --no-fund || npm install --include=dev --include=optional --no-audit --no-fund
  else
    npm install --include=dev --include=optional --no-audit --no-fund
  fi
}
build_app() {
  install_deps && npm run build && test -s .next/BUILD_ID && chmod -R a+rX .next/static
}

if ! build_app; then
  echo "Build mislukt; vorige broncode terugzetten."
  git reset --hard "$OLD_COMMIT"
  if build_app; then
    cp -an "$STATIC_BACKUP/." .next/static/
    prod_pm2 restart "$APP_NAME"
  else
    echo "Ook herstelbuild mislukt. Controleer npm/build-log. PM2 blijft gestopt."
  fi
  exit 1
fi
cp -an "$STATIC_BACKUP/." .next/static/
EXPECTED_BUILD="$(cat .next/BUILD_ID)"
prod_pm2 restart "$APP_NAME"

for attempt in $(seq 1 30); do
  if curl -fsS --max-time 3 "http://127.0.0.1:$APP_PORT/" -o /dev/null; then break; fi
  sleep 1
done
# A running PM2 process alone is not a successful deployment.
if ! POS_EXPECT_BUILD_ID="$EXPECTED_BUILD" node scripts/check-pos-assets.cjs "http://127.0.0.1:$APP_PORT/" "$PUBLIC_URL"; then
  echo "Assetcontrole mislukt; vorige versie herstellen."
  prod_pm2 stop "$APP_NAME"
  git reset --hard "$OLD_COMMIT"
  if build_app; then
    cp -an "$STATIC_BACKUP/." .next/static/
    prod_pm2 restart "$APP_NAME"
  else
    echo "Herstelbuild mislukt; controleer de logs."
  fi
  exit 1
fi
prod_pm2 save
echo "Deployment gecontroleerd: $TARGET | build $EXPECTED_BUILD"
prod_pm2 status "$APP_NAME"
