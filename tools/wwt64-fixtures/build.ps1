param(
    [string]$LlvmBin = "$env:ProgramFiles\LLVM\bin",
    [string]$SdkRoot = "${env:ProgramFiles(x86)}\Windows Kits\10",
    [string]$SdkVersion,
    [string]$VcInclude,
    [switch]$Game,
    [switch]$Native,
    [ValidatePattern('^[0-7]+$')][string]$Inputs
)

$ErrorActionPreference = "Stop"
if (!$SdkVersion) {
    $SdkVersion = Get-ChildItem -Directory -LiteralPath "$SdkRoot\Include" |
        Where-Object { Test-Path -LiteralPath "$SdkRoot\bin\$($_.Name)\x64\fxc.exe" } |
        Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1 -ExpandProperty Name
}
if (!$SdkVersion) { throw "Install the Windows SDK with fxc.exe or specify -SdkVersion." }
if (!$VcInclude) {
    $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    $vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (!$vs) { throw "Install MSVC headers or specify -VcInclude." }
    $tools = Get-ChildItem -Directory -LiteralPath "$vs\VC\Tools\MSVC" |
        Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
    $VcInclude = Join-Path $tools.FullName "include"
}
$sdk = "$SdkRoot\Include\$SdkVersion"
$fxc = "$SdkRoot\bin\$SdkVersion\x64\fxc.exe"
$includes = @("/I$VcInclude", "/I$sdk\ucrt", "/I$sdk\shared", "/I$sdk\um", "/I$sdk\winrt")

function Invoke-FixtureTool([string]$ToolPath, [string[]]$ToolArguments) {
    & $ToolPath @ToolArguments
    if ($LASTEXITCODE -ne 0) { throw "$ToolPath failed with exit code $LASTEXITCODE" }
}

foreach ($api in @(
    @{ Name = "d3d10";   Version = 100; Model = "4_0"; Entry = "D3D10CreateDeviceAndSwapChain" },
    @{ Name = "d3d10_1"; Version = 101; Model = "4_1"; Entry = "D3D10CreateDeviceAndSwapChain1" },
    @{ Name = "d3d11";   Version = 110; Model = "5_0"; Entry = "D3D11CreateDeviceAndSwapChain" }
)) {
    $name = $api.Name
    $target = if ($Game) { "game-$name" } else { $name }
    $dir = "$PSScriptRoot\out\$target"
    $exe = "$dir.exe"
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    foreach ($stage in @("vertex", "pixel")) {
        $shader = if ($stage -eq "vertex") { "vs" } else { "ps" }
        Invoke-FixtureTool $fxc @(
            "/nologo", "/WX", "/T", "${shader}_$($api.Model)", "/E", $shader.ToUpperInvariant(),
            "/Qstrip_debug", "/Qstrip_reflect", "/Vn", "${stage}_code", "/Fh", "$dir\$stage.h",
            "$PSScriptRoot\triangle.hlsl"
        )
    }

    $common = $includes + @(
        "--target=x86_64-pc-windows-msvc", "/nologo", "/O2", "/GS-", "/Zl",
        "/DD3D_VERSION=$($api.Version)", "/I$dir", "/c"
    )
    $objects = @("$dir\triangle.obj")
    if ($Game) {
        $common += "/DWWT_GAME"
        Invoke-FixtureTool "$LlvmBin\clang-cl.exe" ($common + @(
            "/TP", "/std:c++17", "/GR-", "$PSScriptRoot\game.cpp", "/Fo$dir\game.obj"
        ))
        $objects += "$dir\game.obj"
    }
    Invoke-FixtureTool "$LlvmBin\clang-cl.exe" ($common + @(
        "/TC", "/std:c11", "$PSScriptRoot\triangle.c", "/Fo$dir\triangle.obj"
    ))
    Invoke-FixtureTool "$LlvmBin\lld-link.exe" ($objects + @(
        "/machine:x64", "/subsystem:windows", "/entry:entry", "/nodefaultlib", "/timestamp:0", "/base:0x400000",
        "/libpath:$SdkRoot\Lib\$SdkVersion\um\x64", "$name.lib", "dxguid.lib", "/out:$exe"
    ))
    $imports = Invoke-FixtureTool "$LlvmBin\llvm-readobj.exe" @("--coff-imports", $exe)
    $symbols = @($imports | Select-String -Pattern '^\s*Symbol: (\S+)' | ForEach-Object { $_.Matches[0].Groups[1].Value })
    if ($symbols.Count -ne 1 -or $symbols[0] -cne $api.Entry) { throw "Unexpected imports in $exe ($symbols)" }
    Get-FileHash -LiteralPath $exe -Algorithm SHA256
    if ($Native) {
        $vcLib = Join-Path (Split-Path -Parent $VcInclude) "lib\x64"
        $nativeExe = "$dir\native.exe"
        $common += "/DNATIVE_ORACLE"
        Invoke-FixtureTool "$LlvmBin\clang-cl.exe" ($common + @(
            "/TC", "/std:c11", "$PSScriptRoot\triangle.c", "/Fo$dir\reference.obj"
        ))
        Invoke-FixtureTool "$LlvmBin\clang-cl.exe" ($common + @(
            "/TP", "/std:c++17", "/GR-", "$PSScriptRoot\native.cpp", "/Fo$dir\native.obj"
        ))
        $oracle = @("$dir\reference.obj", "$dir\native.obj")
        if ($Game) { $oracle += "$dir\game.obj" }
        Invoke-FixtureTool "$LlvmBin\lld-link.exe" ($oracle + @(
            "/machine:x64", "/subsystem:console", "/timestamp:0", "/libpath:$vcLib",
            "/libpath:$SdkRoot\Lib\$SdkVersion\um\x64", "/libpath:$SdkRoot\Lib\$SdkVersion\ucrt\x64",
            "libcmt.lib", "libvcruntime.lib", "libucrt.lib", "oldnames.lib", "kernel32.lib", "user32.lib",
            "$name.lib", "dxguid.lib", "/out:$nativeExe"
        ))
        if (!$Inputs) { $Inputs = if ($Game) { "4" + "1" * 16 + "0" * 16 + "2" * 16 + "0" * 16 } else { "0" } }
        Invoke-FixtureTool $nativeExe @("$dir.trace", $Inputs)
    }
}
