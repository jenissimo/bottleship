# Builds tools/tests/fixtures/xaudio2-probe.cpp with the installed Visual Studio (x86) and packs logs/xaudio2/probe.wgb
# for tools/harness/regression/xaudio2-sound.harness.ts. With -Native it runs on this PC first, without a sound, and shows
# what the real XAudio2_7.dll (DirectX of June 2010) says: the scenario's expected lines come from there.
param([switch]$Native)
$ErrorActionPreference = 'Stop'
$root = Join-Path $PSScriptRoot '..\logs\xaudio2'
$dir = Join-Path $root 'probe'
New-Item -ItemType Directory -Force $dir | Out-Null
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
$msvc = (Get-ChildItem "$vs\VC\Tools\MSVC" | Sort-Object Name | Select-Object -Last 1).FullName
$kit = "${env:ProgramFiles(x86)}\Windows Kits\10"
$sdk = (Get-ChildItem "$kit\Lib" | Where-Object { Test-Path "$($_.FullName)\um\x86\kernel32.lib" } | Sort-Object Name | Select-Object -Last 1).Name
$path = $env:PATH
$env:PATH = "$msvc\bin\Hostx64\x86;$msvc\bin\Hostx64\x64;$env:SystemRoot\System32;$env:SystemRoot"
$env:INCLUDE = "$msvc\include;$kit\Include\$sdk\ucrt;$kit\Include\$sdk\um;$kit\Include\$sdk\shared"
$env:LIB = "$msvc\lib\x86;$kit\Lib\$sdk\ucrt\x86;$kit\Lib\$sdk\um\x86"
& cl /nologo /O1 /MT /D_CRT_SECURE_NO_WARNINGS "$PSScriptRoot\tests\fixtures\xaudio2-probe.cpp" "/Fo$root\probe.obj" "/Fe$dir\probe.exe" /link /SUBSYSTEM:CONSOLE ole32.lib
if ($LASTEXITCODE) { throw 'cl failed' }
$env:PATH = $path
if ($Native) {
    & "$dir\probe.exe" silent
    Move-Item "$dir\xaudio2.txt" "$root\windows.txt" -Force
    Get-Content "$root\windows.txt"
}
& bun "$PSScriptRoot\make-wgb.ts" $dir "$root\probe.wgb" --install-dir 'C:\Probe' --exe probe.exe --name 'XAudio2 probe' --game-id 'app:xaudio2-probe-v1' --os winxp --ram 1024
if ($LASTEXITCODE) { throw 'packing failed' }