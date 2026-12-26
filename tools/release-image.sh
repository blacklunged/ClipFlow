#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: tools/release-image.sh [--publish REPOSITORY]

Build an image from a clean checkout of the current commit and run the image
smoke test. With --publish, push the verified image under the immutable commit
tag and print the repository digest to use for deployment. The script never
publishes when verification fails.
EOF
}

publish_target=""
if [[ $# -eq 2 && "$1" = "--publish" ]]; then
  publish_target="$2"
elif [[ $# -ne 0 ]]; then
  usage >&2
  exit 2
fi

if [[ -n "$publish_target" ]] && [[ ! "$publish_target" =~ ^[A-Za-z0-9][A-Za-z0-9._:/-]*$ ]]; then
  printf 'Invalid publication repository: %s\n' "$publish_target" >&2
  exit 2
fi

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(git -C "$script_dir/.." rev-parse --show-toplevel)"
cd "$repo_root"

if [[ -n "$(git status --porcelain --untracked-files=normal)" ]]; then
  printf 'Release verification requires a clean checkout\n' >&2
  exit 1
fi

commit="$(git rev-parse HEAD)"
local_image="clipflow-release:${commit}"

docker build --build-arg "CLIPFLOW_REVISION=${commit}" --tag "$local_image" .
bash test/e2e/image-smoke.sh "$local_image" "$commit"

if [[ -z "$publish_target" ]]; then
  printf 'Verified local image: %s\n' "$local_image"
  printf 'No image was published.\n'
  exit 0
fi

remote_tag="${publish_target}:${commit}"
docker tag "$local_image" "$remote_tag"

if ! push_output="$(docker push "$remote_tag" 2>&1)"; then
  printf '%s\n' "$push_output" >&2
  exit 1
fi
printf '%s\n' "$push_output"

digest="$(printf '%s\n' "$push_output" | sed -n 's/.*digest: \(sha256:[0-9a-f]\{64\}\).*/\1/p' | tail -n 1)"
if [[ -z "$digest" ]]; then
  printf 'Docker push did not report an image digest\n' >&2
  exit 1
fi

deploy_image="${publish_target}@${digest}"
printf 'CLIPFLOW_IMAGE=%s\n' "$deploy_image"

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  {
    printf 'digest=%s\n' "$digest"
    printf 'deploy_image=%s\n' "$deploy_image"
  } >> "$GITHUB_OUTPUT"
fi

if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  {
    printf '## Release image\n\n'
    printf -- '- Commit: `%s`\n' "$commit"
    printf -- '- Deployment image: `%s`\n' "$deploy_image"
    printf -- '- Verification: image smoke passed before publication\n'
  } >> "$GITHUB_STEP_SUMMARY"
fi
