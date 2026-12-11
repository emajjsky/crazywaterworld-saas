#!/usr/bin/env bash
# 国内 VPS 初始化（Ubuntu 22.04/24.04 或 Debian 12，root 执行）
set -euo pipefail

APP_DIR=/opt/crazywaterworld
RUN_USER=cw

echo "==> 安装 Node.js 22 与基础工具"
if ! command -v node >/dev/null || [[ "$(node -v | cut -d. -f1 | tr -d v)" -lt 22 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
apt-get install -y git rsync tar

echo "==> 创建运行用户与目录"
id -u "$RUN_USER" >/dev/null 2>&1 || useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$RUN_USER"
mkdir -p "$APP_DIR" "$APP_DIR/protocol" "$APP_DIR/data" "$APP_DIR/backups" \
  "$APP_DIR/work/douyin-game" "$APP_DIR/work/playwright-browsers"

echo "==> 同步代码（先在本机执行 rsync，见 deploy/README.md）"
if [[ ! -f "$APP_DIR/package.json" ]]; then
  echo "!! 尚未同步代码到 $APP_DIR，请先按 README 上传并解压 Git 归档后重跑本脚本"
  exit 1
fi

echo "==> 安装依赖（使用国内镜像）"
cd "$APP_DIR"
npm config set registry https://registry.npmmirror.com
npm ci --no-audit --no-fund
cd gateway && npm ci --no-audit --no-fund && cd ..
node node_modules/playwright-core/cli.js install-deps chromium

echo "==> 目录权限"
chown -R "$RUN_USER:$RUN_USER" "$APP_DIR"
chmod 700 "$APP_DIR/data"

echo "==> 安装 systemd 服务"
cp deploy/crazywaterworld-gateway.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable crazywaterworld-gateway

echo "==> 防火墙：开放 SSH 与 Nginx 的公网端口"
if command -v ufw >/dev/null; then
  ufw allow 22/tcp
  ufw allow 80/tcp
  ufw allow 443/tcp
  ufw --force enable
  ufw status verbose
else
  echo "!! 未检测到 ufw，请在京东云安全组开放 22、80、443，并保持 8080、9080 不对公网开放"
fi

echo "==> 完成。后续步骤："
echo "  1. 上传协议包到 $APP_DIR/protocol/_src_chunks_.wxapkg"
echo "  2. 编辑 /etc/systemd/system/crazywaterworld-gateway.service 核对版本和抖音资源目录"
echo "  3. sudo -u $RUN_USER node gateway/init-admin.mjs <管理员名> <密码>"
echo "  4. systemctl start crazywaterworld-gateway"
echo "  5. 配置每晚备份 crontab（见 deploy/backup.sh）"
