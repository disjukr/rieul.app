$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseInput($env:RIEUL_APP_DISCOVERY_SOURCE, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors -join ', ') }
foreach ($node in $ast.FindAll({
    param($n)
    $n -is [Management.Automation.Language.FunctionDefinitionAst] -and
        $n.Name -in @('LocalPath', 'PackageLaunch', 'LauncherName', 'AppLaunchPath')
}, $false)) { . ([scriptblock]::Create($node.Extent.Text)) }

$root = $env:RIEUL_APP_DISCOVERY_ROOT
$checkedPaths = @{}
$fixed = @{}
function RegisteredAppPath([string] $exe) { if ($exe -eq $script:registeredPath) { $exe } }

$exe = [IO.Path]::Combine($root, 'Editor.exe')
$app = @{ identity = 'arp:editor'; name = 'Editor 2.1 (User)' }
$links = @{ Editor = @(@{target = $exe; supported = $true}) }
if ((AppLaunchPath $app '' $exe $links) -ne $exe) { throw 'Shortcut and matching icon should identify Editor' }
if (AppLaunchPath $app '' '' $links) { throw 'Name alone must not pick an executable' }
$script:registeredPath = $exe
if ((AppLaunchPath $app '' $exe @{}) -ne $exe) { throw 'Registered App Paths should corroborate DisplayIcon' }
$links.Editor[0].arguments = '--source-shortcut-location=start-menu'
if ((AppLaunchPath $app $root $exe $links) -ne $exe -or
    $app.launchArguments -cne '--source-shortcut-location=start-menu') { throw 'Argument-bearing shortcut lost its launch information' }
$links.Editor += @{target = $exe; supported = $true; arguments = '--source-shortcut-location=Start-menu'}
if (AppLaunchPath $app $root $exe $links) { throw 'Conflicting arguments are ambiguous even with the same target' }
$links.Editor[1].arguments = $links.Editor[0].arguments
if ((AppLaunchPath $app $root $exe $links) -ne $exe) { throw 'Identical launchers must be accepted' }
$links.Editor[0].supported = $false
if (AppLaunchPath $app $root $exe $links) { throw 'App Paths must not discard a matching shortcut configuration' }

[xml]$manifest = '<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"><Dependencies><PackageDependency Name="Microsoft.WindowsAppRuntime.2"/></Dependencies><Applications><Application Id="App" Executable="Editor.exe" EntryPoint="Windows.FullTrustApplication"/></Applications></Package>'
$ns = "/*[local-name()='Package']/"
$application = $manifest.SelectSingleNode($ns + "*[local-name()='Applications']/*[local-name()='Application']")
if ((PackageLaunch $root $manifest) -ne $exe) { throw 'A single manifest executable should be resolved regardless of framework dependencies' }
$application.SetAttribute('EntryPoint','Editor.App')
if ((PackageLaunch $root $manifest) -ne $exe) { throw 'A single manifest executable should be resolved regardless of activation type' }
[void]$application.ParentNode.AppendChild($application.CloneNode($true))
if (PackageLaunch $root $manifest) { throw 'Ambiguous manifests must not pick an executable' }
[void]$application.ParentNode.RemoveChild($application.ParentNode.LastChild)
$application.SetAttribute('Executable','..\Editor.exe')
if (PackageLaunch $root $manifest) { throw 'A packaged executable cannot escape its root' }
$application.SetAttribute('Executable','https://example.com/Editor.exe')
if (PackageLaunch $root $manifest) { throw 'A packaged executable must be local' }

