#!/usr/bin/env bash
# 从 GitHub Release 下载对应平台的 ds2api 二进制并解压到插件 bin/ 目录。
# 默认使用上游 CJackHwang/ds2api 的 latest release；
# 如需使用本 fork（含 HIF 风控令牌等增强）的构建产物，设置：
#   DS2API_RELEASE_REPO=dailylights/ds2api-next
# 或直接从源码构建: bash scripts/build-binaries.sh <ds2api 源码目录>
set -euo pipefail

REPO="${DS2API_RELEASE_REPO:-CJackHwang/ds2api}"
PLUGIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN_DIR="${PLUGIN_DIR}/bin"
mkdir -p "${BIN_DIR}"

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"; [ "${OS}" = "darwin" ] && OS="darwin"
ARCH="$(uname -m)"; [ "${ARCH}" = "x86_64" ] && ARCH="amd64"; [ "${ARCH}" = "aarch64" ] && ARCH="arm64"
EXT="tar.gz"; [ "${OS}" = "windows" ] && { OS="windows"; EXT="zip"; }

echo "==> 查询 ${REPO} latest release..."
API_URL="https://api.github.com/repos/${REPO}/releases/latest"
TAG="$(curl -sfL "${API_URL}" | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -1)"
[ -n "${TAG}" ] || { echo "无法获取 release 信息"; exit 1; }
echo "==> ${TAG}"

ARCHIVE="ds2api_${TAG}_${OS}_${ARCH}.${EXT}"
URL="https://github.com/${REPO}/releases/download/${TAG}/${ARCHIVE}"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT

echo "==> 下载 ${URL}"
curl -fL --retry 3 -o "${TMP}/${ARCHIVE}" "${URL}"

echo "==> 解压到 ${BIN_DIR}"
if [ "${EXT}" = "zip" ]; then
  unzip -o -q "${TMP}/${ARCHIVE}" -d "${TMP}/x"
else
  tar -xzf "${TMP}/${ARCHIVE}" -C "${TMP}/x" 2>/dev/null || mkdir -p "${TMP}/x" && tar -xzf "${TMP}/${ARCHIVE}" -C "${TMP}/x"
fi
# 可执行文件精确匹配（避免误抓 ds2api-favicon.svg 等资源）；
# 归档内为 ds2api_<tag>_<label>/ 嵌套结构，用 find 兼容任意层级
BIN_PATH="$(find "${TMP}/x" -type f \( -name 'ds2api' -o -name 'ds2api.exe' \) | head -1)"
[ -n "${BIN_PATH}" ] || { echo "压缩包内未找到 ds2api 可执行文件"; ls -R "${TMP}/x" | head -20; exit 1; }
cp "${BIN_PATH}" "${BIN_DIR}/ds2api-${OS}-${ARCH}"
chmod +x "${BIN_DIR}/ds2api-${OS}-${ARCH}"

# 管理面板静态资源（归档内 static/，与二进制同层）配套分发
STATIC_SRC="$(find "${TMP}/x" -type d -path '*/static/admin' | head -1)"
if [ -n "${STATIC_SRC}" ]; then
  rm -rf "${PLUGIN_DIR}/static"
  mkdir -p "${PLUGIN_DIR}/static"
  cp -R "$(dirname "${STATIC_SRC}")/." "${PLUGIN_DIR}/static/"
  echo "==> 已同步 static/ 到插件根目录"
else
  echo "⚠️ 归档内未找到 static/，管理面板将不可用（仅 API 可用）"
fi

echo "==> 完成: ${BIN_DIR}/ds2api-${OS}-${ARCH}"
