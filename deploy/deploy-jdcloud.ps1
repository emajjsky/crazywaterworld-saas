[CmdletBinding()]
param(
  [string]$KeyPath = (Join-Path $env:USERPROFILE '.ssh\freshchef_tencent_cloud'),
  [switch]$RebootVps
)

$ErrorActionPreference = 'Stop'
$HostAddress = '111.228.2.22'
$repository = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$branch = (& git -C $repository branch --show-current).Trim()
if ($branch -ne 'foxbobo') {
  throw "部署脚本只接受 foxbobo 分支，当前分支为 $branch。"
}

$changes = & git -C $repository status --porcelain
if ($LASTEXITCODE -ne 0) {
  throw '无法读取 Git 工作区状态。'
}
if ($changes) {
  throw '工作区存在未提交改动，请先提交后再部署。'
}

$commit = (& git -C $repository rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0) {
  throw '无法读取当前提交。'
}
$remoteHead = (& git -C $repository ls-remote origin "refs/heads/$branch")
if ($LASTEXITCODE -ne 0) {
  throw '无法读取 origin 上的分支，请检查 Git 网络连接。'
}
if (($remoteHead -split '\s+')[0] -ne $commit) {
  throw '当前提交尚未推送到 origin/foxbobo。'
}
if (-not (Test-Path -LiteralPath $KeyPath -PathType Leaf)) {
  throw "找不到京东云 SSH 私钥：$KeyPath"
}

$shortCommit = $commit.Substring(0, 7)
$timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$archive = Join-Path ([IO.Path]::GetTempPath()) "crazywaterworld-$shortCommit.tar"
$remoteArchive = "/tmp/crazywaterworld-$shortCommit.tar"
$backup = "/opt/crazywaterworld/backups/pre-deploy-$shortCommit-$timestamp.tar.gz"
$sshArguments = @(
  '-i', $KeyPath,
  '-o', 'IdentitiesOnly=yes',
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=15'
)

try {
  & git -C $repository archive --format=tar --output=$archive HEAD
  if ($LASTEXITCODE -ne 0) {
    throw '创建 Git 部署归档失败。'
  }

  $backupCommand = "set -e; test ! -e $backup; tar -czf $backup --exclude=./data --exclude=./protocol --exclude=./work --exclude=./backups --exclude=./node_modules --exclude=./gateway/node_modules --exclude=./output --exclude=./.git -C /opt/crazywaterworld .; test -s $backup; tar -tzf $backup >/dev/null"
  & ssh.exe @sshArguments "root@$HostAddress" $backupCommand
  if ($LASTEXITCODE -ne 0) {
    throw '京东云部署前备份失败。'
  }

  & scp.exe @sshArguments $archive "root@${HostAddress}:$remoteArchive"
  if ($LASTEXITCODE -ne 0) {
    throw '上传部署归档失败。'
  }

  $deployCommand = "set -e; tar -xf $remoteArchive -C /opt/crazywaterworld; rm -f $remoteArchive; cd /opt/crazywaterworld; npm ci --no-audit --no-fund; cd gateway; npm ci --no-audit --no-fund; cd ..; npm run build:ui; systemctl restart crazywaterworld-gateway; test `$(systemctl is-active crazywaterworld-gateway) = active; test `$(curl --retry 20 --retry-connrefused --retry-delay 2 --retry-max-time 60 --max-time 15 -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/platform/login) = 200; test `$(curl --retry 20 --retry-connrefused --retry-delay 2 --retry-max-time 60 --max-time 15 -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:9080/platform/admin) = 302; sha256sum src/homeland.mjs src/world.mjs src/ui/dist/client/console-client.js; ls -lh $backup"
  & ssh.exe @sshArguments "root@$HostAddress" $deployCommand
  if ($LASTEXITCODE -ne 0) {
    throw '部署、网关重启或本机健康检查失败，请检查京东云网关日志。'
  }

  if ($RebootVps) {
    & ssh.exe @sshArguments "root@$HostAddress" 'systemctl reboot'
    if ($LASTEXITCODE -ne 0) {
      throw 'VPS 重启命令未能成功发送。'
    }

    $reconnected = $false
    for ($attempt = 0; $attempt -lt 36; $attempt++) {
      Start-Sleep -Seconds 5
      & ssh.exe @sshArguments "root@$HostAddress" 'systemctl is-active crazywaterworld-gateway && curl --max-time 8 -fsS -o /dev/null http://127.0.0.1:8080/platform/login' *> $null
      if ($LASTEXITCODE -eq 0) {
        $reconnected = $true
        break
      }
    }
    if (-not $reconnected) {
      throw '京东云 VPS 在 3 分钟内未完成重启后的健康检查。'
    }
  }

  Write-Host "已部署提交 $shortCommit 到京东云 $HostAddress。"
  Write-Host "部署前备份：$backup"
  if ($RebootVps) {
    Write-Host 'VPS 已重启，SSH 与网关健康检查均已恢复。'
  }
}
finally {
  Remove-Item -LiteralPath $archive -Force -ErrorAction SilentlyContinue
}
