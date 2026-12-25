param(
  [Parameter(Mandatory = $true)]
  [string] $RuntimeDir,
  [string] $RuntimeExe = '',
  [string] $Token = $env:GITHUB_TOKEN,
  [string] $Repo = 'GNZ48LKJ/AI-text-to-image',
  [switch] $UseExistingBuild,
  [switch] $NoPush
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$version = (Get-Content -LiteralPath "$root\VERSION" -Raw -Encoding utf8).Trim()
$tag = "v$version"
$manifest = Get-Content -LiteralPath "$root\app\package.json" -Raw -Encoding utf8 | ConvertFrom-Json
if ($manifest.version -ne $version) { throw "VERSION ($version) 与 app/package.json ($($manifest.version)) 不一致" }
$changelog = Get-Content -LiteralPath "$root\CHANGELOG.md" -Raw -Encoding utf8
$changelog = $changelog -replace "`r`n", "`n"
$pattern = "(?ms)^## v$([regex]::Escape($version))\b.*?(?=^## |\z)"
$match = [regex]::Match($changelog, $pattern)
if (!$match.Success) { throw "CHANGELOG.md 缺少 ## v$version 版本记录" }
$notes = $match.Value.Trim()

if (!(Test-Path -LiteralPath "$root\.git")) { throw '当前目录不是 Git 仓库' }
$branch = (& git -C $root branch --show-current).Trim()
if ($branch -ne 'main') { throw "请先切到 main 分支（当前：$branch）" }
$remote = & git -C $root remote get-url origin 2>$null
if ($LASTEXITCODE -ne 0 -or !$remote) {
  & git -C $root remote add origin "https://github.com/$Repo.git"
  if ($LASTEXITCODE -ne 0) { throw '添加 origin 失败' }
} elseif ($remote -notmatch [regex]::Escape("github.com/$Repo")) {
  throw "origin 指向了其它仓库：$remote"
}

if (!$UseExistingBuild) {
  & "$root\packaging\build.ps1" -RuntimeDir $RuntimeDir -RuntimeExe $RuntimeExe
  if ($LASTEXITCODE -ne 0) { throw "构建失败：$LASTEXITCODE" }
}
$assetPath = Join-Path $root "dist\AI-Outpaint-Blank-v$version-x64.exe"
if (!(Test-Path -LiteralPath $assetPath)) { throw "未找到安装包：$assetPath" }
$asset = Get-Item -LiteralPath $assetPath
$assetName = "AI-Outpaint-Blank-v$version-x64.exe"
$hash = (Get-FileHash -LiteralPath $asset.FullName -Algorithm SHA256).Hash

& git -C $root add --all
if ($LASTEXITCODE -ne 0) { throw 'git add 失败' }
& git -C $root diff --cached --quiet
if ($LASTEXITCODE -ne 0) {
  & git -C $root commit -m "release: v$version"
  if ($LASTEXITCODE -ne 0) { throw 'git commit 失败（检查 git 用户配置）' }
}
& git -C $root rev-parse -q --verify "refs/tags/$tag" | Out-Null
if ($LASTEXITCODE -ne 0) {
  & git -C $root tag -a $tag -m "AI 扩图工作台（空白版）$tag"
  if ($LASTEXITCODE -ne 0) { throw '创建标签失败' }
}

if ($NoPush) {
  "已构建并提交（未推送）：$($asset.FullName)`nSHA256 $hash"
  return
}
if (!$Token) { throw '缺少 GitHub 令牌：请设置 GITHUB_TOKEN 环境变量或传入 -Token（不要写入仓库）' }

function Sync-GitHubViaApi {
  param([string]$Root, [string]$RepoName, [string]$GithubToken, [string]$Tag)
  $apiBase = "https://api.github.com/repos/$RepoName"
  $gh = @{
    Authorization = "Bearer $GithubToken"
    Accept = 'application/vnd.github+json'
    'User-Agent' = 'AI-Outpaint-Release'
    'X-GitHub-Api-Version' = '2022-11-28'
  }
  $paths = @(& git -C $Root -c core.quotepath=false ls-tree -r --name-only HEAD)
  if (!$paths.Count) { throw '没有可同步的文件' }
  $entries = @()
  foreach ($path in $paths) {
    $local = Join-Path $Root ($path -replace '/', '\')
    if (!(Test-Path -LiteralPath $local -PathType Leaf)) { throw "缺少文件：$path" }
    $content = [Convert]::ToBase64String([IO.File]::ReadAllBytes($local))
    $blobBody = @{ content = $content; encoding = 'base64' } | ConvertTo-Json -Compress
    $blob = Invoke-RestMethod -Uri "$apiBase/git/blobs" -Method Post -Headers $gh -ContentType 'application/json; charset=utf-8' -Body $blobBody -TimeoutSec 60
    $entries += [ordered]@{ path = $path; mode = '100644'; type = 'blob'; sha = $blob.sha }
  }
  $treeJson = @{ tree = $entries } | ConvertTo-Json -Depth 6 -Compress
  $tree = Invoke-RestMethod -Uri "$apiBase/git/trees" -Method Post -Headers $gh -ContentType 'application/json; charset=utf-8' -Body $treeJson -TimeoutSec 60

  $refResp = Invoke-WebRequest -Uri "$apiBase/git/ref/heads/main" -Headers $gh -SkipHttpErrorCheck -TimeoutSec 30
  $parents = @()
  if ($refResp.StatusCode -eq 200) {
    $parentRef = $refResp.Content | ConvertFrom-Json
    $parents = @($parentRef.object.sha)
  } elseif ($refResp.StatusCode -ne 404) {
    throw "读取远程 main 失败：HTTP $($refResp.StatusCode)"
  }
  $message = (& git -C $Root log -1 --pretty=%s).Trim()
  if (!$message) { $message = "release: $Tag" }
  $commitBody = @{ message = $message; tree = $tree.sha; parents = $parents } | ConvertTo-Json -Depth 5 -Compress
  $commit = Invoke-RestMethod -Uri "$apiBase/git/commits" -Method Post -Headers $gh -ContentType 'application/json; charset=utf-8' -Body $commitBody -TimeoutSec 60
  if ($refResp.StatusCode -eq 200) {
    $updateBody = @{ sha = $commit.sha; force = $false } | ConvertTo-Json -Compress
    $null = Invoke-RestMethod -Uri "$apiBase/git/refs/heads/main" -Method Patch -Headers $gh -ContentType 'application/json; charset=utf-8' -Body $updateBody -TimeoutSec 60
  } else {
    $createBody = @{ ref = 'refs/heads/main'; sha = $commit.sha } | ConvertTo-Json -Compress
    $null = Invoke-RestMethod -Uri "$apiBase/git/refs" -Method Post -Headers $gh -ContentType 'application/json; charset=utf-8' -Body $createBody -TimeoutSec 60
  }

  $tagResp = Invoke-WebRequest -Uri "$apiBase/git/ref/tags/$Tag" -Headers $gh -SkipHttpErrorCheck -TimeoutSec 30
  if ($tagResp.StatusCode -eq 404) {
    $tagBody = @{ tag = $Tag; message = "AI 扩图工作台（空白版）$Tag"; object = $commit.sha; type = 'commit' } | ConvertTo-Json -Compress
    $tagObj = Invoke-RestMethod -Uri "$apiBase/git/tags" -Method Post -Headers $gh -ContentType 'application/json; charset=utf-8' -Body $tagBody -TimeoutSec 60
    $tagRefBody = @{ ref = "refs/tags/$Tag"; sha = $tagObj.sha } | ConvertTo-Json -Compress
    $null = Invoke-RestMethod -Uri "$apiBase/git/refs" -Method Post -Headers $gh -ContentType 'application/json; charset=utf-8' -Body $tagRefBody -TimeoutSec 60
  } elseif ($tagResp.StatusCode -ne 200) {
    throw "读取远程标签失败：HTTP $($tagResp.StatusCode)"
  }
  "GitHub API 同步完成：main -> $($commit.sha.Substring(0, 8))，标签 $Tag"
}

$pair = "x-access-token:$Token"
$encodedPair = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes($pair))
$authHeader = "AUTHORIZATION: Basic $encodedPair"
& git -C $root -c "http.extraheader=$authHeader" push origin main
$synced = $LASTEXITCODE -eq 0
if ($synced) {
  & git -C $root -c "http.extraheader=$authHeader" push origin $tag
  $synced = $LASTEXITCODE -eq 0
}
if (!$synced) {
  Write-Warning 'Git HTTPS 推送失败，改用 GitHub API 同步提交和标签'
  Sync-GitHubViaApi -Root $root -RepoName $Repo -GithubToken $Token -Tag $tag
}

$api = "https://api.github.com/repos/$Repo"
$headers = @{
  Authorization = "Bearer $Token"
  Accept = 'application/vnd.github+json'
  'User-Agent' = 'AI-Outpaint-Release'
  'X-GitHub-Api-Version' = '2022-11-28'
}
$release = $null
try {
  $release = Invoke-RestMethod -Uri "$api/releases/tags/$tag" -Headers $headers -TimeoutSec 30
} catch {
  $status = $_.Exception.Response.StatusCode.value__
  if ($status -ne 404) { throw "查询 Release 失败：$($_.Exception.Message)" }
}
if (!$release) {
  $body = [ordered]@{
    tag_name = $tag
    name = "AI 扩图工作台（空白版）$tag"
    body = "$notes`n`n### 安装包`n- 文件：$($asset.Name)`n- 大小：$([Math]::Round($asset.Length / 1MB, 2)) MiB`n- SHA-256：``$hash```n- 适用：Windows 10/11 x64（空白版，不含 API 配置）"
    draft = $false
    prerelease = $false
  } | ConvertTo-Json -Depth 5
  $release = Invoke-RestMethod -Uri "$api/releases" -Method Post -Headers $headers -ContentType 'application/json; charset=utf-8' -Body $body -TimeoutSec 30
}

foreach ($old in @($release.assets)) {
  if ($old.name -eq $assetName -or $old.name -eq $asset.Name) {
    Invoke-RestMethod -Uri "$api/releases/assets/$($old.id)" -Method Delete -Headers $headers -TimeoutSec 30 | Out-Null
  }
}
$uploadUrl = "https://uploads.github.com/repos/$Repo/releases/$($release.id)/assets"
$encodedName = [uri]::EscapeDataString($assetName)
$uploaded = Invoke-RestMethod -Uri "${uploadUrl}?name=$encodedName" -Method Post -Headers $headers -ContentType 'application/octet-stream' -InFile $asset.FullName -TimeoutSec 900
"Release: $($release.html_url)"
"Asset: $($uploaded.name) ($([Math]::Round($uploaded.size / 1MB, 2)) MiB)"
"Download: $($uploaded.browser_download_url)"
"SHA256: $hash"
