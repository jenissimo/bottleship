# Builds exceptions.dll with the installed Visual Studio (x86). Run it after a change to
# exceptions.cpp and commit the result.
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
$msvc = (Get-ChildItem "$vs\VC\Tools\MSVC" | Sort-Object Name | Select-Object -Last 1).FullName
$env:PATH = "$msvc\bin\Hostx64\x86;$msvc\bin\Hostx64\x64;$env:SystemRoot\System32;$env:SystemRoot"
$env:INCLUDE = ''
$env:LIB = "$msvc\lib\x86"
$work = Join-Path ([IO.Path]::GetTempPath()) "crt-exceptions-$PID"
New-Item -ItemType Directory -Force $work | Out-Null
try {
    Push-Location $work
    & cl /nologo /c /std:c++14 /O2 /EHsc /GR /GS- /Zc:sizedDealloc- /Zl "$here\exceptions.cpp"
    if ($LASTEXITCODE) { throw 'exceptions.dll: cl failed' }
    # The import libraries: the classes of `std` and the language support are in MSVCR100, the rest is in MSVCRT.
    $symbols = & dumpbin /nologo /symbols exceptions.obj | Where-Object { $_ -match 'UNDEF' } | ForEach-Object { ($_ -split '\|')[1].Trim().Split(' ')[0] -replace '^__imp_', '' } | Sort-Object -Unique
    $names = @($symbols | Where-Object { $_ -match '^\?' -and $_ -notmatch '^\?\?_7type_info' })
    $old = @($names | Where-Object { $_ -match '^\?(\?[0-9]|what@)(exception|bad_cast|bad_typeid|__non_rtti_object)@@' -or $_ -eq '?name@type_info@@QBEPBDXZ' })
    $new = @($names | Where-Object { $old -cnotcontains $_ }) + '__CxxFrameHandler3', '__RTDynamicCast', '__RTtypeid', '_CxxThrowException'
    Set-Content msvcrt.def (@('LIBRARY MSVCRT.dll', 'EXPORTS') + $old)
    Set-Content msvcr100.def (@('LIBRARY MSVCR100.dll', 'EXPORTS') + $new)
    foreach ($name in 'msvcrt', 'msvcr100') { & lib /nologo /machine:x86 /def:$name.def /out:$name-imports.lib | Out-Null }
    # The compiler calls the throw function by its stdcall name; msvcr100 exports it without one.
    Set-Content support.cpp @"
extern "C" void* _imp___CxxThrowException;
extern "C" __declspec(naked, noreturn) void __stdcall _CxxThrowException(void*, _ThrowInfo*) { __asm { jmp dword ptr [_imp___CxxThrowException] } }
extern "C" void* typeInfoVtable[2] = { &typeInfoVtable, 0 };
"@
    & cl /nologo /c /O2 /GS- /Zl support.cpp
    if ($LASTEXITCODE) { throw 'support.obj: cl failed' }
    & link /nologo /DLL /NOENTRY /NODEFAULTLIB /INCREMENTAL:NO /OPT:REF /SAFESEH:NO /MANIFEST:NO /DYNAMICBASE:NO /BASE:0x10000000 /OUT:exceptions.dll `
        '/alternatename:??_7type_info@@6B@=_typeInfoVtable' exceptions.obj support.obj msvcrt-imports.lib msvcr100-imports.lib libvcruntime.lib
    if ($LASTEXITCODE) { throw 'exceptions.dll: link failed' }
    Copy-Item exceptions.dll $here -Force
} finally {
    Pop-Location
    Remove-Item -Recurse -Force $work
}