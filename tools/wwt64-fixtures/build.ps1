param(
    [string]$LlvmBin = "$env:ProgramFiles\LLVM\bin",
    [string]$SdkRoot = "${env:ProgramFiles(x86)}\Windows Kits\10",
    [string]$SdkVersion,
    [string]$VcInclude,
    [switch]$Game,
    [switch]$Indexed,
    [switch]$Resize,
    [switch]$Callbacks,
    [switch]$I386,
    [switch]$Standalone,
    [switch]$X86,
    [switch]$Native,
    [ValidatePattern('^[0-7]+$')][string]$Inputs
)

$ErrorActionPreference = "Stop"
if ($Game -and ($Indexed -or $Resize)) { throw "Choose -Game, -Indexed or -Resize." }
if ($Callbacks -and $I386) { throw "Choose either -Callbacks or -I386." }
if ($X86 -and (!$Standalone -or $Native)) { throw "-X86 builds the standalone fixtures only." }
if (($Callbacks -or $I386) -and ($Game -or $Indexed -or $Resize)) { throw "Build the probes separately from the Direct3D fixtures." }
$hlsl = if ($Indexed -or $Resize) { "indexed.hlsl" } else { "triangle.hlsl" }
if (!$SdkVersion) {
    $SdkVersion = Get-ChildItem -Directory -LiteralPath "$SdkRoot\Include" |
        Where-Object {
            if ($Callbacks -or $I386) { Test-Path -LiteralPath "$($_.FullName)\um\Windows.h" }
            else { Test-Path -LiteralPath "$SdkRoot\bin\$($_.Name)\x64\fxc.exe" }
        } |
        Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1 -ExpandProperty Name
}
if (!$SdkVersion) { throw "Install the Windows SDK (including FXC for graphics fixtures) or specify -SdkVersion." }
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

function Test-FixtureImports([string]$Image, [string[]]$Expected) {
    $imports = Invoke-FixtureTool "$LlvmBin\llvm-readobj.exe" @("--coff-imports", $Image)
    $symbols = @($imports | Select-String -Pattern '^\s*Symbol: (\S+)' | ForEach-Object { $_.Matches[0].Groups[1].Value })
    if ($symbols.Count -ne $Expected.Count -or (Compare-Object $Expected $symbols -CaseSensitive)) {
        throw "Unexpected imports in $Image ($symbols)"
    }
    Get-FileHash -LiteralPath $Image -Algorithm SHA256
}

if ($Callbacks -or $I386) {
    $name = if ($I386) { "i386" } else { "callbacks" }
    $machine = if ($I386) { "x86" } else { "x64" }
    $target = if ($I386) { "i686-pc-windows-msvc" } else { "x86_64-pc-windows-msvc" }
    $libs = @("kernel32.lib")
    if ($Callbacks) { $libs += "user32.lib" }
    $dir = "$PSScriptRoot\out\standalone-$name"
    $exe = "$dir.exe"
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    Invoke-FixtureTool "$LlvmBin\clang-cl.exe" ($includes + @(
        "--target=$target", "/nologo", "/O2", "/GS-", "/Zl", "/c",
        "/TC", "/std:c11", "$PSScriptRoot\$name.c", "/Fo$dir\$name.obj"
    ))
    Invoke-FixtureTool "$LlvmBin\lld-link.exe" (@(
        "$dir\$name.obj", "/machine:$machine", "/subsystem:windows", "/entry:start", "/nodefaultlib",
        "/timestamp:0", "/base:0x400000", "/libpath:$SdkRoot\Lib\$SdkVersion\um\$machine", "/out:$exe"
    ) + $libs)
    if ($I386) {
        Test-FixtureImports $exe @("ExitProcess", "GetModuleHandleW", "Sleep")
    } else {
        Test-FixtureImports $exe @(
            "ExitProcess", "FreeLibrary", "GetCurrentThreadId", "GetLastError", "GetModuleFileNameW",
            "GetModuleHandleW", "GetProcAddress", "LoadLibraryW", "Sleep", "CreateWindowExW",
            "DefWindowProcW", "DestroyWindow", "DispatchMessageW", "IsWindow", "RegisterClassExW"
        )
    }
    if ($Native) {
        $probe = Start-Process -FilePath $exe -WindowStyle Hidden -Wait -PassThru
        if ($probe.ExitCode -ne 0) { throw "Native $name probe failed with exit code $($probe.ExitCode)." }
        Write-Host "Native $name probe exited successfully."
    }
    return
}

$machine = if ($X86) { "x86" } else { "x64" }
$triple = if ($X86) { "i686-pc-windows-msvc" } else { "x86_64-pc-windows-msvc" }
foreach ($api in @(
    @{ Name = "d3d10";   Version = 100; Model = "4_0"; Entry = "D3D10CreateDeviceAndSwapChain" },
    @{ Name = "d3d10_1"; Version = 101; Model = "4_1"; Entry = "D3D10CreateDeviceAndSwapChain1" },
    @{ Name = "d3d11";   Version = 110; Model = "5_0"; Entry = "D3D11CreateDeviceAndSwapChain" }
)) {
    $name = $api.Name
    $target = if ($Game) { "game-$name" } elseif ($Resize) { "resize-$name" } elseif ($Indexed) { "indexed-$name" } else { $name }
    if ($Standalone) { $target = "standalone-$target" }
    if ($X86) { $target += "-x86" }
    $dir = "$PSScriptRoot\out\$target"
    $exe = "$dir.exe"
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    foreach ($stage in @("vertex", "pixel")) {
        $shader = if ($stage -eq "vertex") { "vs" } else { "ps" }
        Invoke-FixtureTool $fxc @(
            "/nologo", "/WX", "/T", "${shader}_$($api.Model)", "/E", $shader.ToUpperInvariant(),
            "/Qstrip_debug", "/Qstrip_reflect", "/Vn", "${stage}_code", "/Fh", "$dir\$stage.h",
            "$PSScriptRoot\$hlsl"
        )
    }

    $common = $includes + @(
        "--target=$triple", "/nologo", "/O2", "/GS-", "/Zl",
        "/DD3D_VERSION=$($api.Version)", "/I$dir", "/c"
    )
    $objects = @("$dir\triangle.obj")
    if ($Indexed -or $Resize) { $common += "/DWWT_INDEXED" }
    if ($Resize) { $common += "/DWWT_RESIZE" }
    if ($Game) {
        $common += "/DWWT_GAME"
        Invoke-FixtureTool "$LlvmBin\clang-cl.exe" ($common + @(
            "/TP", "/std:c++17", "/GR-", "$PSScriptRoot\game.cpp", "/Fo$dir\game.obj"
        ))
        $objects += "$dir\game.obj"
    }
    $entry = "entry"
    $expected = @($api.Entry)
    $guest = $common
    if ($Standalone) {
        $entry = "start"
        $guest += "/DWWT_STANDALONE"
        Invoke-FixtureTool "$LlvmBin\clang-cl.exe" ($guest + @(
            "/TC", "/std:c11", "$PSScriptRoot\standalone.c", "/Fo$dir\standalone.obj"
        ))
        $objects += @("$dir\standalone.obj", "user32.lib", "kernel32.lib")
        $expected += @("CreateWindowExW", "PeekMessageW", "TranslateMessage", "DispatchMessageW",
            "IsWindow", "DestroyWindow", "Sleep", "ExitProcess")
    }
    Invoke-FixtureTool "$LlvmBin\clang-cl.exe" ($guest + @(
        "/TC", "/std:c11", "$PSScriptRoot\triangle.c", "/Fo$dir\triangle.obj"
    ))
    Invoke-FixtureTool "$LlvmBin\lld-link.exe" ($objects + @(
        "/machine:$machine", "/subsystem:windows", "/entry:$entry", "/nodefaultlib", "/timestamp:0", "/base:0x400000",
        "/libpath:$SdkRoot\Lib\$SdkVersion\um\$machine", "$name.lib", "dxguid.lib", "/out:$exe"
    ))
    Test-FixtureImports $exe $expected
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
