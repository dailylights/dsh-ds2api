#!/usr/bin/env bash
# 交叉编译 ds2api 并放入插件 bin/ 目录（按 DSH 桌面端可能的运行平台）
# 用法: bash scripts/build-binaries.sh [ds2api 源码目录]
set -euo pipefail

SRC_DIR="${1:-/workspace/repos/ds2api}"
PLUGIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${PLUGIN_DIR}/bin"

mkdir -p "${OUT_DIR}"
cd "${SRC_DIR}"

# 保证内嵌 vcs.revision = 已提交 HEAD 且 vcs.modified=false（打包脚本会强校验）
if [ "${BUILD_ALLOW_DIRTY:-0}" != "1" ]; then
  if [ -n "$(git status --porcelain)" ]; then
    echo "错误：ds2api 源码工作区不干净，构建会带上 vcs.modified=true。" >&2
    echo "请先提交所有改动，或在确认仅调试时设置 BUILD_ALLOW_DIRTY=1。" >&2
    exit 1
  fi
fi

# WebUI 静态资源：管理面板从磁盘 static/admin 加载（无 embed），
# 与二进制同仓分发到插件根目录（运行时经 exeDir/../static/admin 兜底命中）
echo "==> 构建 WebUI（若尚未构建）"
if [ ! -f "${SRC_DIR}/static/admin/index.html" ]; then
  (cd webui && pnpm install --silent && pnpm build)
fi
echo "==> 同步 static/ 到插件根目录"
rm -rf "${PLUGIN_DIR}/static"
cp -R "${SRC_DIR}/static" "${PLUGIN_DIR}/static"

for target in \
  "linux/amd64" \
  "linux/arm64" \
  "darwin/amd64" \
  "darwin/arm64" \
  "windows/amd64"; do
  os="${target%%/*}"
  arch="${target##*/}"
  ext=""
  [ "${os}" = "windows" ] && ext=".exe"
  echo "==> building ds2api-${os}-${arch}${ext}"
  GOTOOLCHAIN=auto GOSUMDB=sum.golang.org GOPROXY=https://proxy.golang.org,direct GOOS="${os}" GOARCH="${arch}" CGO_ENABLED=0 \
    go build -trimpath -ldflags "-s -w" -o "${OUT_DIR}/ds2api-${os}-${arch}${ext}" ./cmd/ds2api
done

echo "==> 完成，产物:"
ls -lh "${OUT_DIR}"
