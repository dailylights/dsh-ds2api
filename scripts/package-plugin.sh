#!/usr/bin/env bash
# SPDX-License-Identifier: MITNC-1.0
# Copyright (c) 2026 dailylights — original dsh-ds2api contribution (MIT + NO CLAUDE).
#
# 生成可离线直接安装的完整插件包（含全平台 ds2api 二进制、static 管理台资源、代码与脚本）。
# 用法：bash scripts/package-plugin.sh [输出目录，默认 dist/]
# 产物：dist/dsh-ds2api-<version>.zip（解压出顶层目录 dsh-ds2api/）与 dist/SHA256SUMS
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="$(node -p "require('$ROOT/package.json').version")"
DIST="${1:-$ROOT/dist}"
STAGE_ROOT="$(mktemp -d)"
STAGE="$STAGE_ROOT/dsh-ds2api"
trap 'rm -rf "$STAGE_ROOT"' EXIT

mkdir -p "$DIST" "$STAGE"
for f in index.js package.json plugin.json cordis.patch.yml README.md LICENSE; do
  cp "$ROOT/$f" "$STAGE/$f"
done
cp -R "$ROOT/lib" "$ROOT/bin" "$ROOT/static" "$ROOT/scripts" "$STAGE/"
chmod +x "$STAGE/scripts/"*.sh "$STAGE/bin/"ds2api-*

# 防误打包：数据/依赖/日志/临时文件
rm -rf "$STAGE/data" "$STAGE/node_modules" "$STAGE/.git"
find "$STAGE" -name '*.log' -o -name '.DS_Store' -o -name '*.tmp*' | xargs -r rm -f

# 完整性自检：关键文件必须齐备
for need in index.js lib/client.js lib/panel.js lib/credential.js bin/ds2api-linux-amd64 bin/ds2api-darwin-arm64 bin/ds2api-windows-amd64.exe static/admin/index.html; do
  [ -e "$STAGE/$need" ] || { echo "缺少必要文件: $need" >&2; exit 1; }
done
# 禁止把密钥/数据打进包
if find "$STAGE" \( -name 'config.json' -o -name 'plugin-key.json' -o -name 'settings.json' -o -name '*.log' \) | grep -q .; then
  echo "检测到数据/密钥文件，拒绝打包" >&2; exit 1
fi

ZIP="$DIST/dsh-ds2api-$VERSION.zip"
rm -f "$ZIP"
( cd "$STAGE_ROOT" && zip -rq "$ZIP" dsh-ds2api )

echo "已生成："
ls -lh "$ZIP"
echo "SHA-256："
( cd "$DIST" && sha256sum "dsh-ds2api-$VERSION.zip" | tee SHA256SUMS )
