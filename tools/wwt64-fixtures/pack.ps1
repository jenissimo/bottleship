# Run after build.ps1 -Standalone, with -Game and -Indexed in separate builds.
# Example: ./tools/wwt64-fixtures/pack.ps1 -Variant game -Api d3d11
param(
    [ValidateSet("all", "game", "indexed", "triangle", "callbacks", "i386", "fullscreen")][string]$Variant = "all",
    [ValidateSet("all", "d3d10", "d3d10_1", "d3d11")][string]$Api = "all",
    [string]$Root = "G:\playable\astra64",
    [switch]$X86
)

$ErrorActionPreference = "Stop"
if ($Root -notmatch '^[A-Za-z]:[\\/]') { throw "Choose an absolute local path for -Root." }
$Root = [IO.Path]::GetFullPath($Root)
$packer = Join-Path (Split-Path -Parent $PSScriptRoot) "make-wgb.ts"

function New-FixtureDirectory([IO.DirectoryInfo]$Directory) {
    # Check parents before creating any children. A linked worktree has a .git file.
    if ($Directory.Parent) { New-FixtureDirectory $Directory.Parent }
    if ($Directory.Name -eq ".git") { throw "Refusing to write inside .git." }
    if (!$Directory.Exists) {
        $Directory.Create()
        $Directory.Refresh()
    }
    if ($Directory.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Choose a path without directory links: $($Directory.FullName)"
    }
    if (Test-Path -LiteralPath (Join-Path $Directory.FullName ".git")) {
        throw "WGB staging and output must stay outside Git checkouts: $($Directory.FullName)"
    }
}

function New-FixtureBundle([string]$Name, [string]$Exe, [string]$Title) {
    $source = Join-Path $PSScriptRoot "out\$Exe"
    if (!(Test-Path -LiteralPath $source -PathType Leaf)) {
        throw "Missing $source. Run build.ps1 for the selected standalone fixture first."
    }
    $stage = Join-Path $Root "stage\$Name"
    $bundle = Join-Path $Root "$Name.wgb"
    New-FixtureDirectory ([IO.DirectoryInfo]$stage)
    # make-wgb walks the entire tree. Never pack extra files from a reused stage.
    foreach ($item in Get-ChildItem -LiteralPath $stage -Force) {
        if ($item.Name -cne $Exe -or $item.PSIsContainer -or $item.LinkType) {
            throw "Unexpected staging entry: $($item.FullName)"
        }
    }
    foreach ($existing in Get-ChildItem -LiteralPath $Root -Filter "$Name.wgb" -Force) {
        if ($existing.PSIsContainer -or $existing.LinkType) { throw "Expected a regular file: $bundle" }
    }
    Copy-Item -LiteralPath $source -Destination (Join-Path $stage $Exe)
    $gameId = "app:astra64-" + $Name.Replace("_", "-")
    $windows = if ($X86) { @("--os", "win7", "--direct3d10") } else { @("--os", "winxp") }
    & bun $packer $stage $bundle --name $Title --game-id $gameId --exe $Exe @windows --width 512 --height 512 --bpp 32
    if ($LASTEXITCODE -ne 0) { throw "make-wgb failed for $Name (exit $LASTEXITCODE)." }
    Get-FileHash -LiteralPath $bundle -Algorithm SHA256
}

if ($Variant -in @("callbacks", "i386", "fullscreen")) {
    if ($Api -ne "all") { throw "The standalone probes do not select a graphics API." }
    if ($Variant -eq "fullscreen") {
        $suffix = if ($X86) { "-x86" } else { "" }
        New-FixtureBundle "fullscreen$suffix" "standalone-fullscreen$suffix.exe" "DXGI full screen"
        return
    }
    if ($X86) { throw "The other two probes have one architecture each." }
    if ($Variant -eq "i386") {
        New-FixtureBundle "i386" "standalone-i386.exe" "Win32 i386 image probe"
    } else {
        New-FixtureBundle "callbacks" "standalone-callbacks.exe" "Win64 callback and module probe"
    }
    return
}

$titles = [ordered]@{ game = "Lumen Drift"; indexed = "Indexed checkerboard"; triangle = "Triangle" }
$versions = [ordered]@{ d3d10 = "10"; d3d10_1 = "10.1"; d3d11 = "11" }
foreach ($kind in $titles.Keys) {
    if ($Variant -ne "all" -and $Variant -ne $kind) { continue }
    foreach ($renderer in $versions.Keys) {
        if ($Api -ne "all" -and $Api -ne $renderer) { continue }
        $name = "$kind-$renderer"
        $exe = if ($kind -eq "triangle") { "standalone-$renderer" } else { "standalone-$name" }
        if ($X86) { $name += "-x86"; $exe += "-x86" }
        New-FixtureBundle $name "$exe.exe" "$($titles[$kind]) (Direct3D $($versions[$renderer]))"
    }
}
