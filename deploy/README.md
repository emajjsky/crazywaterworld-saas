# 多用户版部署与运维手册

自用非收费服务：网关（登录/配额/代理/日志/管理端）+ 每用户一个原版 worker 子进程。
纯 HTTP，IP+端口访问，防火墙只放行 2 个端口，不做 IP 白名单。

## 架构与端口

| 端口 | 用途 | 暴露 |
|---|---|---|
| 8080 | 用户端：`/platform/login` 登录，壳页内嵌完整控制台 | 公网（防火墙放行） |
| 9080 | 管理端：`/platform/admin` 账号/配额/日志 | 公网（防火墙放行） |
| 18999 | 内部日志上报（worker → 网关） | 仅 127.0.0.1 |
| 18000+ | 每用户 worker 控制台 | 仅 127.0.0.1 |

数据布局：

```
/opt/crazywaterworld/
  data/platform/users.json      # 平台用户、密码哈希、配额到期日、分配流水
  data/platform/sessions.json   # 会话
  data/platform/logs/*.jsonl    # 操作日志，按北京日分文件，保留 7 天
  data/users/<uid>/             # 每用户游戏凭据/挂机配置/用量账本（0700）
  protocol/_src_chunks_.wxapkg  # 游戏协议包（CW_PROTO_BUNDLE）
  work/cdn/resources/           # 配置表/地图，CDN 自动更新，全局共享
  work/douyin-game/             # 抖音小游戏静态资源，扫码登录共享
  work/playwright-browsers/     # 抖音扫码用 Chromium，按需下载并共享
  backups/                      # 每晚数据备份，保留 14 天
```

## 首次部署

1. 本机同步代码到 VPS（排除本地数据与依赖）：

   ```bash
   rsync -avz --delete \
     --exclude node_modules --exclude data --exclude output \
     --exclude .git --exclude .idea --exclude work/ \
     -e ssh ./ root@<VPS_IP>:/opt/crazywaterworld/
   ```

2. 上传协议包（从 Windows 微信机器取，见下文「协议更新」）：

   ```bash
   scp _src_chunks_.wxapkg root@<VPS_IP>:/opt/crazywaterworld/protocol/
   ```

   抖音扫码还需要上传一份已下载的抖音小游戏资源目录。请将包含 `src/settings*.json` 和 `subpackages/` 的版本目录放入 `/opt/crazywaterworld/work/douyin-game/`，例如执行 `scp -r <本机版本目录> root@<VPS_IP>:/opt/crazywaterworld/work/douyin-game/`。登录服务会扫描该目录中的版本子目录，也可以在 systemd 中把 `CW_DOUYIN_GAME_DIR` 指向单个版本目录。初始化脚本会创建共享 Chromium 缓存目录并安装浏览器系统依赖。

3. VPS 上执行初始化：

   ```bash
   bash /opt/crazywaterworld/deploy/setup-vps.sh
   ```

4. 核对 systemd 里的 `CW_RESOURCE_APP_VERSION`（当前游戏客户端版本号），然后初始化管理员并启动：

   ```bash
   cd /opt/crazywaterworld
   sudo -u cw node gateway/init-admin.mjs <管理员名> <密码>
   systemctl start crazywaterworld-gateway
   systemctl status crazywaterworld-gateway
   ```

   管理员名避免用 admin/root 等常见名（管理端暴露在公网，易被猜解爆破）；密码同样不要用默认弱口令。

5. 配置备份 crontab：

   ```bash
   crontab -e
   # 加入：0 3 * * * /opt/crazywaterworld/deploy/backup.sh >> /opt/crazywaterworld/backups/backup.log 2>&1
   ```

6. 云厂商安全组 + 本机防火墙双重确认：只放行 22（SSH，建议限源 IP）、8080、9080。

## 日常使用

- 管理员可手动创建用户，也可以在「注册邀请码」中输入自定义码（例如 `haomao666`），并设置可用次数、截止日期和赠送天数。自定义码不区分大小写，明文保存在管理员列表中，管理员可以随时查看和复制。升级前只保存摘要的旧邀请码无法恢复明文，管理员可为其换发新码。使用者通过登录页的「使用邀请码注册」自助开户，注册成功后才消耗一次使用次数。
- 邀请码赠送天数和管理员追加天数都会进入用户的可分配余额。使用者登录后可用手机号密码或短信验证码绑定最多 10 个游戏角色，再自行给每个角色分配天数。角色额度按北京自然日独立倒计时，分配一经确认就锁定，不能修改或再次分配；每个角色不再共用同一个到期日。
- 云端支持益世界 APP、微信扫码、支付宝扫码和抖音扫码登录。抖音扫码运行于服务端的无头 Chromium，需要管理员上传抖音小游戏版本资源到 `work/douyin-game/`，首次扫码时会将 Chromium 下载到共享缓存目录。电脑微信/抖音采集仍依赖运行控制台的本机桌面客户端，云端 worker 不开放这两种采集方式。
- 使用多角色时，云端「导入配置」会将文件中的第一份挂机配置应用到当前选中的游戏角色。
- 配额到期：对应角色的游戏操作会被服务端拦截，自动托管会暂停；同一用户的其他有效角色仍可使用，平台登录和账号管理入口仍然保留。
- 删除用户是级联操作：停 worker → 删数据目录 → 删配额记录/会话/日志，不可恢复。
- 操作日志在管理端查询，保留 7 天，每日零点自动清理。

## 协议更新（长期运维硬依赖）

游戏更新协议后所有 worker 会拒连。协议包没有远程下载渠道，必须人工搬运：

1. 在 Windows 或 Mac 微信上进入一次游戏（让微信缓存最新分包）。
2. 找到缓存里版本最高的 `_src_chunks_.wxapkg`：
   - Windows：`%APPDATA%\Tencent\xwechat\radium\users\<用户哈希>\applet\packages\wx2ea52a972ea18e5e\<版本>\`
   - Mac（微信 4.x，已实测可用）：`~/Library/Containers/com.tencent.xinWeChat/Data/Documents/app_data/radium/users/<用户哈希>/applet/packages/wx2ea52a972ea18e5e/<版本>/`
   （也可用项目 `tools/` 下的采集脚本辅助定位。）
3. 传到 VPS 覆盖 `/opt/crazywaterworld/protocol/_src_chunks_.wxapkg`。
4. `systemctl restart crazywaterworld-gateway`（worker 会随网关重启重新加载协议）。

## 游戏客户端版本更新（配置表/地图）

配置表与地图由 CDN 自动下载，但版本发现依赖 `CW_RESOURCE_APP_VERSION`：

1. 游戏客户端发新版后，确认新版本号（Windows 微信缓存目录名或游戏公告）。
2. 修改 `/etc/systemd/system/crazywaterworld-gateway.service` 里的 `CW_RESOURCE_APP_VERSION=x.y.z`。
3. `systemctl daemon-reload && systemctl restart crazywaterworld-gateway`。
4. 也可在 VPS 上手动执行 `npm run sync-resources` 立即拉取并验证。

版本不匹配时资源更新器会报错并暂停新操作（保护机制），日志里可见。

## 故障排查

| 现象 | 排查 |
|---|---|
| 用户端 502/503 | 管理端总览看 worker 状态；`journalctl -u crazywaterworld-gateway -f`；多为协议包缺失/过期 |
| worker 启动失败 | 看管理端 worker 的 stderrTail；确认 `CW_PROTO_BUNDLE` 文件存在且完整 |
| 登录报错渠道停用 | 云端保留 APP、微信扫码、支付宝扫码和抖音扫码；电脑客户端采集需要对应本机桌面环境 |
| 抖音扫码提示找不到游戏资源 | 上传包含 `src/settings*.json` 和 `subpackages/` 的抖音小游戏版本目录，并检查 systemd 中的 `CW_DOUYIN_GAME_DIR` 与 `cw` 用户读取权限 |
| 抖音扫码提示浏览器不可用 | 检查 Chromium 系统依赖是否已安装、服务器能否访问抖音官网和 Playwright 浏览器下载源，并检查 `PLAYWRIGHT_BROWSERS_PATH` 可写 |
| 配额没到期却被停 | 检查用户是否被停用；服务器时钟是否准确（`timedatectl`，北京时间制） |
| 磁盘增长 | 日志 7 天自动清理；备份保留 14 天；`du -sh data/users/*` 查异常用户 |

## 安全注意

- 纯 HTTP 自用：密码与游戏凭据明文过公网，仅限可信小范围使用；如后续要加密，前置 Caddy 自签 TLS 即可，代码无需改。
- `data/users/<uid>/accounts.json` 含游戏登录凭据，目录权限 0700，备份文件妥善保管。
- 管理端密码建议 12 位以上；网关自带登录限速（10 次/15 分钟）。
- 升级代码：rsync 后 `npm ci`（根目录与 gateway/ 各一次）→ `systemctl restart`。data/ 与 protocol/ 不在同步范围，不会被覆盖。

## 本地开发自测

```bash
cd gateway && npm install && npm test     # 网关 15 项自测（无需协议包）
cd .. && npm run test:offline             # fork 原有离线回归
```

macOS 上跑 fork 回归需 `TMPDIR=/private/tmp npm run test:offline`（/var 符号链接会导致个别测试的路径断言失败，Linux/Windows 无此问题）。
