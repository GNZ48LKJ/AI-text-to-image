param(
  [Parameter(Mandatory = $true)]
  [string] $RuntimeDir,
  [string] $RuntimeExe = '',
  [string] $NsisDir = '',
  [switch] $KeepStage
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$app = Join-Path $root 'app'
$versionFile = Join-Path $root 'VERSION'
$version = (Get-Content -LiteralPath $versionFile -Raw -Encoding utf8).Trim()
$manifest = Get-Content -LiteralPath "$app\package.json" -Raw -Encoding utf8 | ConvertFrom-Json
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "VERSION 必须是 x.y.z: $version" }
if ($manifest.version -ne $version) { throw "VERSION ($version) 与 app/package.json ($($manifest.version)) 不一致" }
if ($manifest.name -ne 'ai-outpaint-console-clean') { throw '只允许构建空白版' }

$RuntimeDir = (Resolve-Path -LiteralPath $RuntimeDir).Path
if (!$RuntimeExe) {
  $RuntimeExe = @('electron.exe', 'AI扩图工作台.exe') |
    Where-Object { Test-Path -LiteralPath (Join-Path $RuntimeDir $_) } |
    Select-Object -First 1
}
$RuntimeExePath = Join-Path $RuntimeDir $RuntimeExe
if (!$RuntimeExe -or !(Test-Path -LiteralPath $RuntimeExePath)) {
  throw '找不到 Electron 运行时入口（electron.exe 或 AI扩图工作台.exe），请指定 -RuntimeDir / -RuntimeExe'
}

$runtime = @(
  'chrome_100_percent.pak', 'chrome_200_percent.pak', 'd3dcompiler_47.dll', 'dxcompiler.dll',
  'dxil.dll', 'electron_wer.dll', 'ffmpeg.dll', 'icudtl.dat', 'libEGL.dll', 'libGLESv2.dll',
  'LICENSE', 'LICENSES.chromium.html', 'resources.pak', 'snapshot_blob.bin',
  'v8_context_snapshot.bin', 'version', 'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll'
)
$files = [ordered]@{}
$files['AI扩图工作台.exe'] = $RuntimeExePath
foreach ($name in $runtime) {
  $path = Join-Path $RuntimeDir $name
  if (Test-Path -LiteralPath $path) { $files[$name] = $path }
}
if (!$files.Contains('icudtl.dat') -or !$files.Contains('resources.pak')) {
  throw 'RuntimeDir 不是完整的 Electron 运行时'
}
foreach ($locale in Get-ChildItem -LiteralPath (Join-Path $RuntimeDir 'locales') -File -Filter '*.pak') {
  $files["locales\$($locale.Name)"] = $locale.FullName
}
foreach ($folder in 'desktop','web','server','shared') {
  foreach ($item in Get-ChildItem -LiteralPath "$app\$folder" -File -Recurse) {
    if ($item.Extension -notin '.js','.cjs','.html','.css','.ico','.png') { throw "Unexpected app file $($item.Name)" }
    $inner = [IO.Path]::GetRelativePath($app, $item.FullName)
    if ($inner -match '[!$"]|^\.') { throw 'Unexpected source path' }
    $relative = "resources\app\$inner"
    $files[$relative] = $item.FullName
  }
}
$files['resources\app\package.json'] = "$app\package.json"
$files['使用说明.txt'] = Join-Path $PSScriptRoot '使用说明.txt'
foreach ($required in 'resources\app\desktop\main.cjs','resources\app\web\index.html','resources\app\web\app.js','resources\app\server\index.js','resources\app\shared\layout.js') {
  if (!$files.Contains($required)) { throw "构建文件缺失：$required" }
}

if (!$NsisDir) { $NsisDir = Join-Path $root '.build-tools\nsis-bundle\windows' }
if (!(Test-Path -LiteralPath (Join-Path $NsisDir 'makensis.exe'))) {
  $tools = Join-Path $root '.build-tools'
  $archive = Join-Path $tools 'nsis-bundle-3.12.tar.gz'
  New-Item -Path $tools -ItemType Directory -Force | Out-Null
  if (!(Test-Path -LiteralPath $archive)) {
    Invoke-WebRequest -Uri 'https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis%401.2.1/nsis-bundle-3.12.tar.gz' -OutFile $archive -TimeoutSec 120
  }
  if ((Get-FileHash -LiteralPath $archive).Hash -ne '56997fdefe25e7928a1a68b4583d08b240b66cf660234053b20131a74cc082f4') {
    throw 'NSIS checksum mismatch'
  }
  tar.exe -xf $archive -C $tools 'nsis-bundle/windows'
  if ($LASTEXITCODE -ne 0) { throw 'NSIS extraction failed' }
  $NsisDir = Join-Path $tools 'nsis-bundle\windows'
}
$env:NSISDIR = $NsisDir
$compiler = Join-Path $NsisDir 'makensis.exe'

$buildDir = Join-Path $root 'build'
$stage = Join-Path $buildDir 'stage'
if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
New-Item -ItemType Directory -Path $stage -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'empty.json') -Destination "$stage\empty-providers.json"
$utf8 = [Text.UTF8Encoding]::new($false)
[IO.File]::WriteAllText("$stage\edition.txt", "ai-outpaint-console-clean $version", $utf8)

$install = [Collections.Generic.List[string]]::new()
$uninstall = [Collections.Generic.List[string]]::new()
$folders = [Collections.Generic.HashSet[string]]::new()
$size = 0L
$lastFolder = ''
foreach ($relative in $files.Keys) {
  $file = Get-Item -LiteralPath $files[$relative]
  $size += $file.Length
  $folder = [IO.Path]::GetDirectoryName($relative)
  if ($folder -ne $lastFolder) {
    $install.Add(('SetOutPath "$INSTDIR\{0}"' -f $folder))
    $lastFolder = $folder
  }
  $install.Add(('File "/oname={0}" "{1}"' -f [IO.Path]::GetFileName($relative), $file.FullName))
  if ($relative -ne 'AI扩图工作台.exe') { $uninstall.Add(('Delete "$INSTDIR\{0}"' -f $relative)) }
  while ($folder) {
    [void]$folders.Add($folder)
    $folder = [IO.Path]::GetDirectoryName($folder)
  }
}
foreach ($folder in ($folders | Sort-Object Length -Descending)) {
  $uninstall.Add(('RMDir "$INSTDIR\{0}"' -f $folder))
}
$bom = [Text.UTF8Encoding]::new($true)
[IO.File]::WriteAllLines("$stage\install.nsh", $install, $bom)
[IO.File]::WriteAllLines("$stage\uninstall.nsh", $uninstall, $bom)

$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Path $dist -Force | Out-Null
$output = Join-Path $dist "AI-Outpaint-Blank-v$version-x64.exe"
& $compiler /V2 /INPUTCHARSET UTF8 "/DVERSION=$version" "/DSTAGE=$stage" "/DSIZE_KB=$([Math]::Ceiling($size / 1KB))" "/DICON=$app\desktop\icon.ico" "/DOUTPUT=$stage\workbench-x64.exe" "$PSScriptRoot\installer.nsi"
if ($LASTEXITCODE -ne 0) { throw "NSIS exited with $LASTEXITCODE" }
[IO.File]::Move("$stage\workbench-x64.exe", $output, $true)
if (!$KeepStage) {
  $checked = (Resolve-Path -LiteralPath $stage).Path
  if ($checked -ne "$buildDir\stage") { throw 'Unexpected build stage path' }
  Remove-Item -LiteralPath $checked -Recurse -Force
}
$hash = (Get-FileHash -LiteralPath $output -Algorithm SHA256).Hash
"{0}`n{1} bytes`nSHA256 {2}" -f $output, (Get-Item -LiteralPath $output).Length, $hash
