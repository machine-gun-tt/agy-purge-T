<#
.SYNOPSIS
  agy-purge 一键安装 / 卸载 / 修复（Windows）

.DESCRIPTION
  只接受真正的 Node.js 运行时。**不再把 Antigravity.exe 当 Node 用**——
  直接拉起宿主 exe 会触发 Windows「无法验证发布者」的安全警告，hooks 每次调用
  都会拉一次 200MB 的 Electron，严重时会让 Antigravity 自己打不开。

.EXAMPLE
  .\install.ps1
  .\install.ps1 -Scope project -Grants
  .\install.ps1 -Repair
  .\install.ps1 -Uninstall
  .\install.ps1 -AllowShimRuntime     # 没有 Node 时，允许用宿主自带的 agy-node 垫片（会有安全提示）
#>
[CmdletBinding()]
param(
  [ValidateSet('user', 'project')][string]$Scope = 'user',
  [switch]$Grants,
  [switch]$Uninstall,
  [switch]$Repair,
  [switch]$PurgePrompt,
  [switch]$AllowShimRuntime,
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$cli = Join-Path $root 'bin/agy-purge.mjs'

function Test-NodeLike {
  param([string]$Path)
  if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return $false }
  # 只探测 node 自己的版本；不对宿主 exe 做任何执行，避免引出 Windows 安全警告
  try {
    $out = & $Path -v 2>$null
  } catch {
    return $false
  }
  if ($LASTEXITCODE -ne 0 -or -not $out) { return $false }
  $v = "$out".Trim().TrimStart('v')
  $major = 0
  [void][int]::TryParse(($v.Split('.')[0]), [ref]$major)
  return ($major -ge 18)
}

function Resolve-NodeRuntime {
  if ($env:AGY_PURGE_NODE) {
    if (Test-NodeLike $env:AGY_PURGE_NODE) { return @{ Path = $env:AGY_PURGE_NODE; Note = 'AGY_PURGE_NODE' } }
    throw "AGY_PURGE_NODE 指向的不是可用的 Node(>=18)：$env:AGY_PURGE_NODE"
  }

  $onPath = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($onPath -and (Test-NodeLike $onPath.Source)) {
    return @{ Path = $onPath.Source; Note = 'PATH' }
  }

  $shim = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'Antigravity/bin/agy-node.cmd'
  if ($AllowShimRuntime -and (Test-Path -LiteralPath $shim)) {
    Write-Warning '使用 Antigravity 自带的 agy-node 垫片：它内部会拉起 Antigravity.exe，可能触发系统安全提示。'
    return @{ Path = $shim; Note = 'agy-node 垫片（显式允许）'; Shim = $true }
  }

  throw @"
未找到可用的 Node.js（>= 18）。

请任选其一：
  1. 安装 Node.js 18+：https://nodejs.org   （推荐，安装后重开终端再跑本脚本）
  2. 已有 Node 但不在 PATH：`$env:AGY_PURGE_NODE = 'C:\path\to\node.exe'`
  3. 不想装 Node：加 -AllowShimRuntime 使用 Antigravity 自带垫片
     （注意：它内部会拉起 Antigravity.exe，可能弹「无法验证发布者」）

未做任何改动。
"@
}

$runtime = Resolve-NodeRuntime
$runtimePath = $runtime.Path
Write-Host "运行时: $runtimePath ($($runtime.Note))" -ForegroundColor DarkGray

$argsList = @()
if ($Repair) {
  $argsList += 'repair'
} elseif ($Uninstall) {
  $argsList += 'uninstall'
  if ($PurgePrompt) { $argsList += '--purge-prompt' }
} else {
  $argsList += 'install'
  $argsList += '--scope'
  $argsList += $Scope
  if ($Grants) { $argsList += '--grants' }
}
if ($Rest) { $argsList += $Rest }

& $runtimePath $cli @argsList
$code = $LASTEXITCODE

if ($code -eq 0 -and -not $Uninstall) {
  # 安装后自查：hooks.json 绝不能指向宿主 exe
  if ($Scope -eq 'project') {
    $hooksFile = Join-Path (Get-Location) '.agents/plugins/agy-purge/hooks.json'
  } else {
    $cfgRoot = if ($env:ANTIGRAVITY_CONFIG_DIR) { $env:ANTIGRAVITY_CONFIG_DIR } else { Join-Path $HOME '.gemini/config' }
    $hooksFile = Join-Path $cfgRoot 'plugins/agy-purge/hooks.json'
  }
  if (Test-Path -LiteralPath $hooksFile) {
    $raw = Get-Content -LiteralPath $hooksFile -Raw
    if ($raw -match 'Antigravity\.exe') {
      Write-Warning "hooks.json 里仍指向 Antigravity.exe：$hooksFile"
      Write-Warning '这会触发 Windows 安全警告。请装 Node 后运行 .\install.ps1 -Repair 重新渲染。'
      $code = 1
    }
  }
  Write-Host ''
  Write-Host '下一步：完全退出 Antigravity（托盘退出）再打开，然后新开会话。' -ForegroundColor Yellow
  Write-Host '体检：node bin/agy-purge.mjs doctor' -ForegroundColor DarkGray
}

exit $code
