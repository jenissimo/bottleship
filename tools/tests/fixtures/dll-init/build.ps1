# Builds the DLLs with the installed Visual Studio (any 2015+ toolset, x86) and records what they
# say on Windows. Run it after a change to dlls.c and commit all results.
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
$work = Join-Path ([IO.Path]::GetTempPath()) "dll-init-$PID"
New-Item -ItemType Directory -Force $work | Out-Null
try {
    Push-Location $work
    [IO.File]::WriteAllText("$work\nosuch.def", "LIBRARY KERNEL32`r`nEXPORTS`r`n NoSuchFunction`r`n")
    & lib /nologo /machine:x86 /def:nosuch.def /out:nosuch.lib | Out-Null
    function Build($name, $entry, $defines, $libraries, $base) {
        & cl /nologo /O1 /GS- /wd4733 /LD $defines "$here\dlls.c" "/Fe$name.dll" /link /NODEFAULTLIB /SAFESEH:NO /MANIFEST:NO /INCREMENTAL:NO /EMITPOGOPHASEINFO /DEBUG:NONE $entry "/BASE:$base" $libraries kernel32.lib | Out-Host
        if ($LASTEXITCODE) { throw "$name.dll: cl failed" }
    }
    Build test /NOENTRY @('/DPROGRAM') @() 0x10000000
    Build b '/ENTRY:DllMain' @('/DLETTER=\"b\"') @('test.lib') 0x11000000
    Build a '/ENTRY:DllMain' @('/DLETTER=\"a\"', '/DUSES_B') @('test.lib', 'b.lib') 0x12000000
    Build missing '/ENTRY:DllMain' @('/DLETTER=\"m\"', '/DUSES_B', '/DMISSING') @('test.lib', 'b.lib', "$work\nosuch.lib") 0x13000000
    & cl /nologo /O1 /MT "$here\run-native.c" /Ferun-native.exe | Out-Null
    if ($LASTEXITCODE) { throw "run-native.exe: cl failed" }
    cmd /c "run-native.exe > expected.txt"
    if ($LASTEXITCODE) { Get-Content expected.txt -Tail 3; throw "run-native.exe failed" }
    Copy-Item test.dll, a.dll, b.dll, missing.dll, expected.txt $here -Force
} finally {
    Pop-Location
    Remove-Item -Recurse -Force $work
}