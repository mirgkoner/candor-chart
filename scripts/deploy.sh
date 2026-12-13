#!/usr/bin/env bash
# Zip-deploys the committed tree to the Azure web app. Usage: scripts/deploy.sh <resource-group> <app-name>
# The platform runs `npm install` and `npm run build`. Nothing else is changed while it runs.
set -euo pipefail
rg="$1"; app="$2"
tmp="$(mktemp -d)"
git archive --format=zip -o "$tmp/app.zip" HEAD
git rev-parse --short HEAD > "$tmp/COMMIT"
(cd "$tmp" && python -c "import zipfile; z=zipfile.ZipFile('app.zip','a'); z.write('COMMIT'); z.close()")
src="$tmp/app.zip"; command -v cygpath >/dev/null && src="$(cygpath -w "$src")"
az webapp deploy -g "$rg" -n "$app" --src-path "$src" --type zip --timeout 900 -o none
until [ "$(curl -s -m 20 -o /dev/null -w '%{http_code}' "https://$app.azurewebsites.net/api/health")" = "200" ]; do sleep 10; done
curl -s -m 20 "https://$app.azurewebsites.net/api/health"; echo
