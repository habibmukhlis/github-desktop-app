#!/usr/bin/env bash
set -euo pipefail

REPO="${GITHUB_DESKTOP_FORK_REPO:-habibmukhlis/github-desktop-app}"
CHECK_ONLY=0

if [[ "${1:-}" == "--check" ]]; then
  CHECK_ONLY=1
fi

ARCH="$(dpkg --print-architecture)"
TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

INSTALLED_VER=""
if dpkg-query -W -f='${Status}' github-desktop 2>/dev/null | grep -q "install ok installed"; then
  INSTALLED_VER="$(dpkg-query -W -f='${Version}' github-desktop)"
fi

echo "[INFO] Checking latest release from ${REPO} (arch: ${ARCH})..."

ASSET_INFO="$(python3 - "$REPO" "$ARCH" <<'PY'
import json, sys, urllib.request

repo, arch = sys.argv[1], sys.argv[2]
url = f"https://api.github.com/repos/{repo}/releases/latest"
req = urllib.request.Request(url, headers={"User-Agent": "github-desktop-linux-updater"})
try:
    with urllib.request.urlopen(req, timeout=20) as resp:
        data = json.load(resp)
except Exception as e:
    print(f"ERROR:{e}", file=sys.stderr)
    sys.exit(1)

tag = data.get("tag_name", "")
for asset in data.get("assets", []):
    name = asset.get("name", "")
    if name.endswith(f"_{arch}.deb"):
        print(f"{tag}\t{name}\t{asset.get('browser_download_url', '')}")
        sys.exit(0)

print(f"ERROR:No _{arch}.deb asset found in release {tag}", file=sys.stderr)
sys.exit(2)
PY
)"

TAG="$(echo "$ASSET_INFO" | cut -f1)"
DEB_NAME="$(echo "$ASSET_INFO" | cut -f2)"
DEB_URL="$(echo "$ASSET_INFO" | cut -f3)"
LATEST_VER="${DEB_NAME#github-desktop_}"
LATEST_VER="${LATEST_VER%_${ARCH}.deb}"

echo "[INFO] Installed version: ${INSTALLED_VER:-none}"
echo "[INFO] Latest release:    ${LATEST_VER} (${TAG})"

if [[ -n "$INSTALLED_VER" ]] && dpkg --compare-versions "$INSTALLED_VER" ge "$LATEST_VER"; then
  echo "[OK] github-desktop is already up to date (${INSTALLED_VER})."
  exit 0
fi

if [[ "$CHECK_ONLY" -eq 1 ]]; then
  echo "[INFO] Update available: ${LATEST_VER}"
  exit 0
fi

DEB_PATH="${TMP_DIR}/${DEB_NAME}"
echo "[INFO] Downloading ${DEB_NAME}..."
curl -fL --progress-bar "$DEB_URL" -o "$DEB_PATH"

echo "[INFO] Installing ${DEB_NAME}..."
sudo apt-get update -qq
sudo apt-get install -y "$DEB_PATH"

echo "[OK] github-desktop updated to ${LATEST_VER}."
