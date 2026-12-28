# Builds conform.dll with the installed Visual Studio (any 2015+ toolset, x86) and records what it
# says on Windows. Run it after a change to conform.cpp and commit both results.
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
$msvc = (Get-ChildItem "$vs\VC\Tools\MSVC" | Sort-Object Name | Select-Object -Last 1).FullName
$kit = "${env:ProgramFiles(x86)}\Windows Kits\10"
$sdk = (Get-ChildItem "$kit\Lib" | Where-Object { Test-Path "$($_.FullName)\um\x86\kernel32.lib" } | Sort-Object Name | Select-Object -Last 1).Name
$env:PATH = "$msvc\bin\Hostx64\x86;$msvc\bin\Hostx64\x64;$env:SystemRoot\System32;$env:SystemRoot"
$env:INCLUDE = "$msvc\include;$kit\Include\$sdk\ucrt;$kit\Include\$sdk\um;$kit\Include\$sdk\shared"
$env:LIB = "$msvc\lib\x86;$kit\Lib\$sdk\ucrt\x86;$kit\Lib\$sdk\um\x86"
$work = Join-Path ([IO.Path]::GetTempPath()) "msvcp140-conform-$PID"
New-Item -ItemType Directory -Force $work | Out-Null
try {
    Push-Location $work
    # The test maps the image and calls the export without the entry point, so nothing here may
    # depend on a start-up routine: no security cookie, no thread-safe statics.
    & cl /nologo /std:c++14 /O1 /MD /EHsc /GS- /Gy /Zc:threadSafeInit- /D_CRT_SECURE_NO_WARNINGS "$here\conform.cpp" /LD /Feconform.dll `
        /link /INCREMENTAL:NO /OPT:REF,ICF /MANIFEST:NO /DYNAMICBASE:NO /BASE:0x10000000
    if ($LASTEXITCODE) { throw "conform.dll: cl failed" }
    & cl /nologo /O1 /MT "$here\run-native.cpp" /Ferun-native.exe | Out-Null
    if ($LASTEXITCODE) { throw "run-native.exe: cl failed" }
    cmd /c "run-native.exe conform.dll `"$work\file.bin`" > expected.txt"
    if ($LASTEXITCODE) { Get-Content expected.txt -Tail 3; throw "run-native.exe failed" }
    Copy-Item conform.dll, expected.txt $here -Force
} finally {
    Pop-Location
    Remove-Item -Recurse -Force $work
}
