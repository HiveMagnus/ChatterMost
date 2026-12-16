set -euo pipefail
test "$RUNNER_ENVIRONMENT" = github-hosted
config=/etc/docker/daemon.json
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
if sudo test -s "$config"; then sudo cat "$config"; else echo '{}'; fi |
  jq '.["registry-mirrors"] = (["https://mirror.gcr.io"] + (.["registry-mirrors"] // []))' > "$tmp"
sudo dockerd --validate --config-file="$tmp"
sudo install -m 600 -D "$tmp" "$config"
sudo systemctl reload docker
for attempt in {1..20}; do
  if docker info --format '{{json .RegistryConfig.Mirrors}}' | jq -e 'any(.[]; rtrimstr("/") == "https://mirror.gcr.io")' >/dev/null; then
    exit 0
  fi
  sleep 1
done
exit 1
