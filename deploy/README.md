# 多用户版部署与运维手册

自用非收费服务：网关（登录/配额/代理/日志/管理端）+ 每用户一个原版 worker 子进程。
京东云公网入口通过 Nginx 提供 HTTP/HTTPS，平台网关仅绑定本机回环地址。当前域名为 `haomao888.com`，服务器地址为 `111.228.2.22`，SSH 使用 `root@111.228.2.22`。

京东云部署目标：`root@111.228.2.22`，应用目录为 `/opt/crazywaterworld`，SSH 私钥默认使用 Windows 用户目录下的 `.ssh/freshchef_tencent_cloud`。

## 架构与端口

| 端口 | 用途 | 暴露 |
|---|---|---|
| 80 | Nginx HTTP 入口 | 公网（京东云安全组） |
| 443 | Nginx HTTPS 入口：用户登录与管理页面 | 公网（京东云安全组） |
| 8080 | 用户端：`/platform/login` 登录，壳页内嵌完整控制台 | 仅 127.0.0.1，由 Nginx 转发 |
| 9080 | 管理端：`/platform/admin` 账号/配额/日志 | 仅 127.0.0.1，由 Nginx 转发 |
| 18999 | 内部日志上报（worker → 网关） | 仅 127.0.0.1 |
| 18000+ | 每用户 worker 控制台 | 仅 127.0.0.1 |

数据布局：

```
/opt/crazywaterworld/
  data/platform/users.json      # 平台用户、密码哈希、配额到期日、分配流水
  data/platform/sessions.json   # 会话
  data/platform/logs/*.jsonl    # 操作日志，按北京日分文件，保留 7 天
  data/users/<uid>/             # 每用户游戏凭据/挂机配置/用量账本（0700）
  protocol/game.js              # 当前协议实现
  protocol/_src_chunks_.wxapkg  # 可选的微信原始协议包（CW_PROTO_BUNDLE）
  work/cdn/resources/           # 配置表/地图，CDN 自动更新，全局共享
  work/douyin-game/             # 抖音小游戏静态资源，扫码登录共享
  work/playwright-browsers/     # 抖音扫码用 Chromium，按需下载并共享
  backups/                      # 每晚数据备份，保留 14 天
```

## 首次部署

1. 在 Windows PowerShell 中把代码归档并上传到京东云主机。Git 归档只包含已跟踪的项目文件，不会包含账号数据、依赖、服务器缓存或原始微信协议包：

   ```powershell
   $key = Join-Path $env:USERPROFILE '.ssh\freshchef_tencent_cloud'
   $archive = Join-Path $env:TEMP 'crazywaterworld-initial.tar'
   git archive --format=tar --output=$archive HEAD
   scp -i $key -o IdentitiesOnly=yes $archive root@111.228.2.22:/tmp/crazywaterworld-initial.tar
   ssh -i $key -o IdentitiesOnly=yes root@111.228.2.22 "mkdir -p /opt/crazywaterworld/protocol /opt/crazywaterworld/backups; tar -xf /tmp/crazywaterworld-initial.tar -C /opt/crazywaterworld; rm -f /tmp/crazywaterworld-initial.tar"
   Remove-Item $archive
   ```

2. 上传协议包（从 Windows 微信机器取，见下文「协议更新」）：

   ```powershell
   scp -i $key -o IdentitiesOnly=yes _src_chunks_.wxapkg root@111.228.2.22:/opt/crazywaterworld/protocol/
   ```

   抖音扫码还需要上传一份已下载的抖音小游戏资源目录。请将包含 `src/settings*.json` 和 `subpackages/` 的版本目录放入 `/opt/crazywaterworld/work/douyin-game/`，例如执行 `scp -i $key -o IdentitiesOnly=yes -r <本机版本目录> root@111.228.2.22:/opt/crazywaterworld/work/douyin-game/`。登录服务会扫描该目录中的版本子目录，也可以在 systemd 中把 `CW_DOUYIN_GAME_DIR` 指向单个版本目录。初始化脚本会创建共享 Chromium 缓存目录并安装浏览器系统依赖。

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

6. 在京东云安全组中开放 22（SSH，建议限制来源 IP）、80 和 443。网关端口 8080、9080 只绑定 `127.0.0.1`，不应对公网开放。

## 域名解析与 HTTPS

京东云 DNS 中为 `haomao888.com` 添加以下记录。请在京东云 DNS 中添加根域名 A 记录和 www 子域名 CNAME 记录。

| 主机记录 | 类型 | 记录值 |
|---|---|---|
| `@` | A | `111.228.2.22` |
| `www` | CNAME | `haomao888.com` |

DNS 生效后，在服务器上为根域名和 `www` 一起申请 HTTPS 证书：

```bash
certbot certonly --webroot -w /var/www/cw-acme -d haomao888.com -d www.haomao888.com
```

证书签发成功后，从 Windows PowerShell 上传并安装 Nginx 配置，再检查并重载 Nginx：

```powershell
$key = Join-Path $env:USERPROFILE '.ssh\freshchef_tencent_cloud'
scp -i $key -o IdentitiesOnly=yes deploy/nginx-haomao888.com.conf root@111.228.2.22:/etc/nginx/sites-available/haomao888.com
ssh -i $key -o IdentitiesOnly=yes root@111.228.2.22 'nginx -t && systemctl reload nginx'
```

如果服务器位于中国大陆，域名通过大陆服务器提供网站服务前还需要完成 ICP 备案。IP 访问入口可继续用于故障排查。

## 日常部署

常规更新请在仓库根目录运行部署脚本。脚本只部署已提交并推送到 `origin/foxbobo` 的提交，在服务器生成独立部署备份，保留 `data/`、`protocol/`、`work/` 和 `backups/`，然后安装依赖、构建界面、重启网关并核对本地登录与管理入口。

```powershell
.\deploy\deploy-jdcloud.ps1
```

脚本默认连接 `root@111.228.2.22` 并使用 `.ssh/freshchef_tencent_cloud`。如果私钥放在其他位置，可以通过参数指定：

```powershell
.\deploy\deploy-jdcloud.ps1 -KeyPath 'D:\keys\jdcloud.pem'
```

需要同时重启整台 VPS 时，显式添加 `-RebootVps`。脚本会在主机重新开放 SSH 后检查网关状态与用户端入口：

```powershell
.\deploy\deploy-jdcloud.ps1 -RebootVps
```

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
3. 在 Windows PowerShell 中传到京东云主机覆盖 `/opt/crazywaterworld/protocol/_src_chunks_.wxapkg`。

   ```powershell
   $key = Join-Path $env:USERPROFILE '.ssh\freshchef_tencent_cloud'
   scp -i $key -o IdentitiesOnly=yes _src_chunks_.wxapkg root@111.228.2.22:/opt/crazywaterworld/protocol/
   ```
4. 通过 SSH 重启网关，worker 会随网关重启重新加载协议。

   ```powershell
   $key = Join-Path $env:USERPROFILE '.ssh\freshchef_tencent_cloud'
   ssh -i $key -o IdentitiesOnly=yes root@111.228.2.22 'systemctl restart crazywaterworld-gateway'
   ```

## 游戏客户端版本更新（配置表/地图）

配置表与地图由 CDN 自动下载，但版本发现依赖 `CW_RESOURCE_APP_VERSION`：

1. 游戏客户端发新版后，确认新版本号（Windows 微信缓存目录名或游戏公告）。
2. 修改京东云 `/etc/systemd/system/crazywaterworld-gateway.service` 中的 `CW_RESOURCE_APP_VERSION=x.y.z`。
3. 通过 SSH 执行 `systemctl daemon-reload && systemctl restart crazywaterworld-gateway`。
4. 也可在京东云主机上手动执行 `npm run sync-resources` 立即拉取并验证。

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

- 用户和管理页面通过京东云 Nginx HTTPS 入口访问，网关后端只监听本机地址。账号凭据保存在服务器的 `data/users/<uid>/accounts.json`。
- `data/users/<uid>/accounts.json` 含游戏登录凭据，目录权限 0700，备份文件妥善保管。
- 管理端密码建议 12 位以上；管理端登录按访客 IP 限制为 15 分钟内最多 10 次失败。普通用户登录不再触发 15 分钟全站封锁，邀请码注册仍保留频率限制。
- 升级代码：优先运行 `deploy/deploy-jdcloud.ps1`。脚本会保留服务器数据和协议目录，单独重启 `crazywaterworld-gateway`；`-RebootVps` 会在部署后额外重启整台京东云主机。

## 本地开发自测

```bash
cd gateway && npm install && npm test     # 网关 15 项自测（无需协议包）
cd .. && npm run test:offline             # fork 原有离线回归
```

macOS 上跑 fork 回归需 `TMPDIR=/private/tmp npm run test:offline`（/var 符号链接会导致个别测试的路径断言失败，Linux/Windows 无此问题）。
