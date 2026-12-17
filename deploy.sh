#!/bin/bash
set -Eeuo pipefail

# Simple production deploy: apply the latest GitHub main commit to the VPS.
# No source-code patching, database changes, or service-worker modifications.

APP_DIR="${POS_APP_DIR:-/var/www/bendemen-pos}"
APP_NAME="${POS_APP_NAME:-bendemen-pos}"
APP_PORT="${POS_APP_PORT:-3000}"
BRANCH="main"
REPO_URL="https://github.com/Bendemen-Studios/POS.git"

printf '\n🚀 BENDEMEN POS deploy starten...\n'

if [ "$(id -u)" -ne 0 ]; then
  echo "❌ Start dit script als root (of met sudo)."
  exit 1
fi

cd "$APP_DIR"
command -v git >/dev/null || { echo "❌ git ontbreekt."; exit 1; }
command -v npm >/dev/null || { echo "❌ npm ontbreekt."; exit 1; }
command -v pm2 >/dev/null || { echo "❌ pm2 ontbreekt."; exit 1; }
command -v curl >/dev/null || { echo "curl ontbreekt."; exit 1; }
# Refuse to deploy over a PM2 process serving another checkout.
PM2_INFO="$(pm2 jlist)"
export PM2_INFO APP_NAME APP_DIR
node -e 'const p=JSON.parse(process.env.PM2_INFO).find(p=>p.name===process.env.APP_NAME);if(p&&require("path").resolve(p.pm2_env.pm_cwd)!==require("path").resolve(process.env.APP_DIR)){console.error("PM2 gebruikt een andere map: "+p.pm2_env.pm_cwd+"; stel POS_APP_DIR correct in.");process.exit(1)}'
unset PM2_INFO
OLD_COMMIT="$(git rev-parse HEAD)"

# Preserve VPS-only environment files while GitHub is applied.
for env_file in .env .env.local; do
  if [ -f "$env_file" ]; then
    cp -f "$env_file" "/tmp/bendemen-pos-$(basename "$env_file").backup"
  fi
done

git remote set-url origin "$REPO_URL"
echo "📦 Repository: $REPO_URL"
echo "🔄 GitHub $BRANCH ophalen..."
git fetch --prune origin "$BRANCH"
echo "📌 Commit toepassen: $(git rev-parse --short "origin/$BRANCH")"
git reset --hard "origin/$BRANCH"

# Keep VPS-generated dependency lockfile and environment files.
# package-lock.json is intentionally excluded from git clean so Next.js/NPM
# can keep the resolved SWC platform dependencies between deployments.
git clean -fd -e .env -e .env.local -e package-lock.json

# Restore VPS environment files.
for env_file in .env .env.local; do
  backup="/tmp/bendemen-pos-$(basename "$env_file").backup"
  if [ -f "$backup" ]; then
    cp -f "$backup" "$env_file"
    rm -f "$backup"
  fi
done

if [ ! -f package.json ]; then
  echo "❌ package.json ontbreekt na GitHub update."
  exit 1
fi

echo "📦 Dependencies installeren..."
if [ -f package-lock.json ]; then
  echo "🔒 Bestaande package-lock.json gebruiken met npm ci..."
  # Use the VPS-generated lockfile deterministically. The lockfile is kept
  # outside Git for now because it was generated from the production Linux
  # environment and contains the platform-specific optional SWC packages.
  if ! npm ci --include=dev --include=optional --no-audit --no-fund; then
    echo "⚠️ Lockfile past niet bij package.json; lockfile op VPS vernieuwen..."
    npm install --include=dev --include=optional --no-audit --no-fund --package-lock=true
  fi
else
  echo "🆕 Geen package-lock.json gevonden; deze wordt aangemaakt."
  npm install --include=dev --include=optional --no-audit --no-fund --package-lock=true
fi

echo "🏗️ Production build maken..."
# Stop the old process before replacing files it may still be serving.
if pm2 describe "$APP_NAME" >/dev/null 2>&1; then pm2 stop "$APP_NAME"; fi
# Preserve content-addressed static assets across deployments for open tills.
STATIC_BACKUP="$(mktemp -d)"
if [ -d .next/static ]; then cp -a .next/static/. "$STATIC_BACKUP/"; fi
if ! npm run build; then
  echo "Build mislukt; herstel vorige commit."
  git reset --hard "$OLD_COMMIT"
  npm install --include=dev --include=optional --no-audit --no-fund
  npm run build
  cp -an "$STATIC_BACKUP/." .next/static/
  rm -rf "$STATIC_BACKUP"
  pm2 restart "$APP_NAME" --update-env || true
  exit 1
fi
cp -an "$STATIC_BACKUP/." .next/static/
rm -rf "$STATIC_BACKUP"

echo "🔄 PM2 herstarten..."
if pm2 describe "$APP_NAME" >/dev/null 2>&1; then
  pm2 restart "$APP_NAME" --update-env
else
  if [ -f ecosystem.config.js ]; then
    pm2 start ecosystem.config.js --update-env
  else
    PORT="$APP_PORT" pm2 start npm --name "$APP_NAME" --cwd "$APP_DIR" -- start
  fi
fi

pm2 save
# Check that Next serves real HTML, JS and CSS rather than a proxy error.
for attempt in $(seq 1 30); do
  if curl -fsS --max-time 3 "http://127.0.0.1:$APP_PORT/" -o /tmp/bendemen-pos-health.html; then break; fi
  sleep 1
done
node scripts/check-pos-assets.cjs "http://127.0.0.1:$APP_PORT/"

if ! pm2 describe "$APP_NAME" | grep -q "online"; then
  echo "❌ PM2 kon $APP_NAME niet online krijgen."
  pm2 logs "$APP_NAME" --lines 30 --nostream || true
  exit 1
fi

echo ""
echo "✅ GitHub commit toegepast: $(git rev-parse --short HEAD)"
echo "✅ Build succesvol"
echo "✅ PM2 online"
printf '\n✨ Deploy succesvol voltooid!\n'
pm2 status "$APP_NAME"
