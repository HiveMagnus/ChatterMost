#!/usr/bin/env bash
# Native runners have already tested and scanned these exact archives.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
[[ $SERVICE == postgres || $SERVICE == redis ]]
[[ $IMAGE == "ghcr.io/hivemagnus/chattermost-$SERVICE" ]]
version=$(cat "deploy/support/$SERVICE.version")
[[ $version =~ ^[0-9]+(\.[0-9]+){1,2}-[1-9][0-9]*$ ]]
tag="$IMAGE:$version"
children=()
for arch in amd64 arm64; do
  dir="archives/tested-$arch"
  (cd "$dir" && sha256sum -c image.sha256)
  layout="$dir/layout"
  # Repackage the archive for registry transport without rebuilding any layer.
  skopeo --override-arch "$arch" copy --format oci "docker-archive:$dir/image.tar" "oci:$layout:tested"
  skopeo inspect --config "oci:$layout:tested" | jq -e \
    --arg arch "$arch" --arg commit "$GITHUB_SHA" --arg version "$version" '
      .os=="linux" and .architecture==$arch and
      .config.Labels["org.opencontainers.image.revision"]==$commit and
      .config.Labels["org.opencontainers.image.version"]==$version'
  digest=$(jq -er 'select(.manifests|length==1) | .manifests[0].digest' "$layout/index.json")
  [[ $digest =~ ^sha256:[a-f0-9]{64}$ ]]
  children+=("$IMAGE@$digest")
done

# Refuse to tag a different revision if main moved while either build ran.
test "$(gh api "repos/$GITHUB_REPOSITORY/commits/main" --jq .sha)" = "$GITHUB_SHA"
for i in 0 1; do
  arch=amd64
  if (( i == 1 )); then arch=arm64; fi
  skopeo --override-arch "$arch" copy --preserve-digests \
    "oci:archives/tested-$arch/layout:tested" "docker://${children[$i]}"
done
# The repository now exists. Only a missing manifest permits a new version.
if skopeo inspect --raw "docker://$tag" >/dev/null 2>lookup.err; then
  echo "Refusing to overwrite $tag" >&2
  exit 1
elif ! grep -qi 'manifest unknown' lookup.err; then
  cat lookup.err >&2
  exit 1
fi
docker buildx imagetools create --tag "$tag" "${children[@]}"
digest=$(docker buildx imagetools inspect "$tag" --format '{{.Manifest.Digest}}')
[[ $digest =~ ^sha256:[a-f0-9]{64}$ ]]
docker buildx imagetools inspect "$IMAGE@$digest" --raw | jq -e \
  --arg amd "${children[0]#*@}" --arg arm "${children[1]#*@}" '
  (.manifests|length)==2 and all(.manifests[]; .platform.os=="linux") and
  any(.manifests[]; .platform.architecture=="amd64" and .digest==$amd) and
  any(.manifests[]; .platform.architecture=="arm64" and .digest==$arm)'
echo "digest=$digest" >> "$GITHUB_OUTPUT"
echo "$IMAGE@$digest" >> "$GITHUB_STEP_SUMMARY"
