$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Drawing
$elapsed = [Diagnostics.Stopwatch]::StartNew()
$catalog = New-Object 'System.Collections.Generic.List[object]'
$registered = @{}
$icons = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([StringComparer]::OrdinalIgnoreCase)
$fixed = New-Object 'System.Collections.Generic.Dictionary[string,bool]' ([StringComparer]::OrdinalIgnoreCase)
$handlerByProgId = @{}
$typesByExecutable = @{}
$registry = @{ HKCU = [Microsoft.Win32.Registry]::CurrentUser; HKLM = [Microsoft.Win32.Registry]::LocalMachine }
$checkedPaths = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([StringComparer]::OrdinalIgnoreCase)

function LocalPath([string] $path) {
    # Reject UNC, URLs, device paths, ADS and expanded unresolved variables
    # before touching any provider or asking the shell for metadata.
    $path = [Environment]::ExpandEnvironmentVariables($path.Trim().Trim('"'))
    if ($path -notmatch '^[A-Za-z]:\\[^:*?"<>|]*$' -or $path.Length -gt 4096) { return }
    if ($path -match '(?:^|\\)\.\.(?:\\|$)') { return }
    if ($checkedPaths.ContainsKey($path)) { return $checkedPaths[$path] }
    $checkedPaths[$path] = ''
    $root = $path.Substring(0,3)
    if (-not $fixed.ContainsKey($root)) {
        try { $fixed[$root] = ([IO.DriveInfo]::new($root).DriveType -eq [IO.DriveType]::Fixed) }
        catch { $fixed[$root] = $false }
    }
    if (-not $fixed[$root]) { return }
    # Check physical path components before probing their descendants. A
    # drive-letter path can still be a junction or symlink to a network share.
    $current = $root
    foreach ($part in $path.Substring(3).Split('\',[StringSplitOptions]::RemoveEmptyEntries)) {
        $current = [IO.Path]::Combine($current,$part)
        try { $attributes = [IO.File]::GetAttributes($current) } catch { return }
        if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { return }
    }
    $checkedPaths[$path] = $current
    return $current
}
function ExeFrom([string] $value) {
    $value = [Environment]::ExpandEnvironmentVariables($value.Trim())
    if ($value -match '^"([^"]+\.exe)"(?:,[-0-9]+|\s|$)') { return LocalPath $Matches[1] }
    if ($value -match '^(.+?\.exe)(?:,[-0-9]+|\s|$)') { return LocalPath $Matches[1] }
}
function IconOf([string] $exe) {
    if (-not $exe -or $icons.Count -ge 128) { return }
    if (-not $icons.ContainsKey($exe)) {
      $icons[$exe] = ''
      $icon = $bitmap = $drawing = $stream = $null
      try {
        $icon = [Drawing.Icon]::ExtractAssociatedIcon($exe)
        if (-not $icon) { return }
        $bitmap = New-Object Drawing.Bitmap 32,32
        $drawing = [Drawing.Graphics]::FromImage($bitmap)
        $drawing.DrawIcon($icon, [Drawing.Rectangle]::new(0,0,32,32))
        $stream = New-Object IO.MemoryStream
        $bitmap.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
        if ($stream.Length -le 16384) { $icons[$exe] = [Convert]::ToBase64String($stream.ToArray()) }
      } catch {
      } finally {
        foreach ($item in @($stream,$drawing,$bitmap,$icon)) { if ($null -ne $item) { $item.Dispose() } }
      }
    }
    return $icons[$exe]
}
$seen = @{}
function AddApp([string] $name,[string] $identity,[string] $location,[string] $iconSource,[string] $id,[uri] $logo) {
    if ($catalog.Count -ge 384 -or -not $identity -or -not $name -or $name.Length -gt 256 -or $seen.ContainsKey($identity)) { return }
    $seen[$identity] = $true
    WriteRow @{ index = $catalog.Count; name = $name; identity = $identity; osAppId = $id }
    $catalog.Add(@{ name = $name; identity = $identity; location = $location; iconSource = $iconSource; exe = ''; logo = $logo })
}
function WriteRow($row) {
    [Console]::WriteLine((ConvertTo-Json -InputObject $row -Depth 4 -Compress))
}
function OpenKey([string] $path) {
    try { return $registry[$path.Substring(0,4)].OpenSubKey($path.Substring(6)) }
    catch {}
}
function DefaultValue([string] $path) {
    $entry = OpenKey $path
    if ($null -eq $entry) { return }
    try { return $entry.GetValue('') } finally { $entry.Dispose() }
}
function ExeTypes([string] $exe) {
    if (-not $exe) { return }
    $base = [IO.Path]::GetFileName($exe)
    if (-not $typesByExecutable.ContainsKey($base)) {
        $typesByExecutable[$base] = @(
            foreach ($class in @('HKCU:\Software\Classes','HKLM:\Software\Classes')) {
                $types = OpenKey "$class\Applications\$base\SupportedTypes"
                if ($null -ne $types) {
                    try { $types.GetValueNames() } finally { $types.Dispose() }
                }
            }
        )
    }
    return $typesByExecutable[$base]
}
function HandlerForProgId([string] $progId) {
    if (-not $handlerByProgId.ContainsKey($progId)) {
        $handlerByProgId[$progId] = ''
        foreach ($class in @('HKCU:\Software\Classes','HKLM:\Software\Classes')) {
            $handler = ExeFrom ([string](DefaultValue "$class\$progId\shell\open\command"))
            if ($handler) {
                $handlerByProgId[$progId] = $handler
                break
            }
        }
    }
    return $handlerByProgId[$progId]
}
function ReadRegisteredTypes {
    foreach ($registryRoot in @('HKCU:\Software','HKLM:\Software','HKLM:\Software\WOW6432Node')) {
        $applications = OpenKey "$registryRoot\RegisteredApplications"
        if ($null -eq $applications) { continue }
        try {
            foreach ($appName in ($applications.GetValueNames() | Select-Object -First 384)) {
                if ($elapsed.Elapsed.TotalSeconds -ge 18) { break }
                $capSubKey = [string] $applications.GetValue($appName)
                if ($capSubKey -notmatch '(?i)^Software\\[^:/*?]+$' -or $capSubKey -match '(?:^|\\)\.\.(?:\\|$)') { continue }
                $hive = $registryRoot.Substring(0,5)
                $capPath = "$hive\$capSubKey"
                $cap = OpenKey $capPath
                $assoc = OpenKey "$capPath\FileAssociations"
                try {
                    if ($null -eq $cap -or $null -eq $assoc) { continue }
                    $exe = ExeFrom ([string]$cap.GetValue('ApplicationIcon'))
                    foreach ($extension in ($assoc.GetValueNames() | Select-Object -First 64)) {
                        if ($elapsed.Elapsed.TotalSeconds -ge 18) { break }
                        $progId = [string] $assoc.GetValue($extension)
                        $handler = $exe
                        if (-not $handler -and $progId -match '^[a-zA-Z0-9_.-]{1,256}$') {
                            $handler = HandlerForProgId $progId
                        }
                        if ($handler) {
                            if (-not $registered.ContainsKey($handler)) { $registered[$handler] = New-Object 'System.Collections.Generic.List[string]' }
                            $registered[$handler].Add($extension)
                        }
                    }
                } finally {
                    if ($null -ne $cap) { $cap.Dispose() }
                    if ($null -ne $assoc) { $assoc.Dispose() }
                }
            }
        } finally { $applications.Dispose() }
    }
}

# Use only installed registrations for membership. Paths, file handlers and
# icons enrich those registrations; Start shortcuts and App Paths do not add apps.
$uninstallRoots = @(
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
)
foreach ($root in $uninstallRoots) {
    foreach ($entry in (Get-ChildItem -LiteralPath $root | Select-Object -First 1024)) {
        if ($catalog.Count -ge 384 -or $elapsed.Elapsed.TotalSeconds -ge 9) { break }
        $name = [string] $entry.GetValue('DisplayName')
        if (-not $name -or $entry.GetValue('SystemComponent') -eq 1 -or $entry.GetValue('ParentKeyName')) { continue }
        $kind = [string] $entry.GetValue('ReleaseType')
        if ($kind -in @('Update','Security Update','Hotfix','Update Rollup','Service Pack')) { continue }
        AddApp $name ('arp:' + $entry.Name) ([string]$entry.GetValue('InstallLocation')) ([string]$entry.GetValue('DisplayIcon')) $entry.PSChildName
    }
}

# A package manifest describes the entry point; an execution alias or the
# WindowsApps directory alone does not. Fail closed on ambiguous applications.
function PackageLaunch([string] $root, $manifest) {
    if (!$root -or !$manifest) { return }
    $root = LocalPath $root
    if (!$root) { return }
    $applications = @($manifest.SelectNodes("/*[local-name()='Package']/*[local-name()='Applications']/*[local-name()='Application']"))
    if ($applications.Count -ne 1) { return }
    $app = $applications[0]
    $relative = $app.GetAttribute('Executable')
    if ($relative -notmatch '^[^\\/:*?"<>|]+(?:\\[^\\/:*?"<>|]+)*\.exe$' -or
        $relative -match '(?:^|\\)\.\.?(?:\\|$)') { return }
    $target = LocalPath ([IO.Path]::Combine($root, $relative))
    if (!$target -or ![IO.File]::Exists($target)) { return }
    $uap10 = 'http://schemas.microsoft.com/appx/manifest/uap/windows10/10'
    $runtime = $app.GetAttribute('RuntimeBehavior', $uap10)
    $trust = $app.GetAttribute('TrustLevel', $uap10)
    $classic = $app.GetAttribute('EntryPoint') -ieq 'Windows.FullTrustApplication' -or
        ($runtime -in @('win32App','packagedClassicApp') -and $trust -eq 'mediumIL')
    $needsFramework = @($manifest.SelectNodes("/*[local-name()='Package']/*[local-name()='Dependencies']/*[local-name()='PackageDependency']") |
        Where-Object { $_.GetAttribute('Name') -match '^Microsoft\.(?:WindowsAppRuntime|WinAppRuntime|UI\.Xaml|NET\.Native)(?:\.|$)' }).Count -gt 0
    return @{ executable = $target; needsActivation = !$classic -or $needsFramework }
}
# PackageManager reads installed packages for the helper's active user without
# enumerating other users or depending on winget or a network catalog.
# On current Windows 11, Settings moves these inbox registrations into
# System > System components. They are not installed-app catalog entries.
# Match exact package families so similarly named third-party apps are untouched.
$separateComponents = @{}
if ([Environment]::OSVersion.Version.Build -ge 22631) {
    foreach ($family in @(
        'Microsoft.WindowsStore_8wekyb3d8bbwe',
        'Microsoft.Windows.DevHome_8wekyb3d8bbwe',
        'Microsoft.XboxGamingOverlay_8wekyb3d8bbwe',
        'Microsoft.GetHelp_8wekyb3d8bbwe',
        'Microsoft.YourPhone_8wekyb3d8bbwe',
        'MicrosoftWindows.CrossDevice_cw5n1h2txyewy',
        'Microsoft.ApplicationCompatibilityEnhancements_8wekyb3d8bbwe'
    )) { $separateComponents[$family] = $true }
}
try {
    $packages = [Windows.Management.Deployment.PackageManager,Windows.Management.Deployment,ContentType=WindowsRuntime]::new()
    foreach ($package in $packages.FindPackagesForUser('')) {
        if ($catalog.Count -ge 384 -or $elapsed.Elapsed.TotalSeconds -ge 18) { break }
        try {
            if ($package.IsFramework -or $package.IsResourcePackage -or $package.IsBundle -or $package.IsOptional -or $package.SignatureKind -eq 'System') { continue }
            $id = [string] $package.Id.FamilyName
            if ($separateComponents.ContainsKey($id)) { continue }
            # Installed extensions do not necessarily have a launchable app
            # entry. Never require one to list an installed package.
            $name = ''
            try { $name = [string] $package.DisplayName } catch {}
            if (-not $name) { $name = [string] $package.Id.Name }
            $location = ''
            try { $location = [string] $package.InstalledPath } catch {}
            $logo = $null
            try { $logo = $package.Logo } catch {}
            $index = $catalog.Count
            AddApp $name ('package:' + $id) $location '' $id $logo
            if ($catalog.Count -gt $index) {
                $catalog[$index].packageFullName = [string]$package.Id.FullName
            }
        } catch { continue }
    }
} catch {
    # Package inventory may be unavailable on Windows Server runners.
    # Keep the classic installed registrations in that case.
}

# Start Menu links enrich existing Win32 registrations only. DisplayIcon,
# UninstallString and package directories are not executable entrypoints.
function LauncherName([string] $name) {
    $name = $name.Trim() -replace '\s+\((?:User|System|(?:x86|x64|arm64)|(?:32|64)[ -]bit)\)$',''
    return ($name -replace '\s+(?:version\s+)?v?\d+(?:\.\d+){1,5}\s*$','').Trim()
}

function ReadStartLaunchers([string[]] $roots) {
    $launchers = @{}
    $wanted = @{}
    foreach ($item in $catalog) {
        if ($item.identity.StartsWith('arp:')) {
            $name = LauncherName $item.name
            if ($name) { $wanted[$name] = $true }
        }
    }
    if ($wanted.Count -eq 0) { return $launchers }

    $shell = New-Object -ComObject WScript.Shell
    if (!$shell) { return $launchers }
    $pending = New-Object 'System.Collections.Generic.Queue[string]'
    foreach ($path in $roots) {
        $root = LocalPath $path
        if ($root) { $pending.Enqueue($root) }
    }
    $deadline = [Math]::Min(22, $elapsed.Elapsed.TotalSeconds + 3)
    $count = 0
    try {
        while ($pending.Count -gt 0) {
            $directory = $pending.Dequeue()
            foreach ($entry in (Get-ChildItem -LiteralPath $directory | Select-Object -First 2049)) {
                if (++$count -gt 2048 -or $elapsed.Elapsed.TotalSeconds -ge $deadline) { return @{} }
                if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
                if ($entry.PSIsContainer) {
                    $safeDirectory = LocalPath $entry.FullName
                    if ($safeDirectory) { $pending.Enqueue($safeDirectory) }
                    continue
                }
                if ($entry.Extension -ine '.lnk') { continue }
                $name = LauncherName $entry.BaseName
                if (!$wanted.ContainsKey($name)) { continue }
                $safeLink = LocalPath $entry.FullName
                if (!$safeLink) { continue }
                try {
                    $link = $shell.CreateShortcut($safeLink)
                    $target = LocalPath ([string]$link.TargetPath)
                    if (!$target -or [IO.Path]::GetExtension($target) -ine '.exe' -or ![IO.File]::Exists($target)) { continue }
                    $defaultCwd = [IO.Path]::GetDirectoryName($target)
                    $supported = !$link.Arguments -and (!$link.WorkingDirectory -or (LocalPath $link.WorkingDirectory) -ieq $defaultCwd)
                    if (!$launchers.ContainsKey($name)) {
                        $launchers[$name] = New-Object 'System.Collections.Generic.List[object]'
                    }
                    $launchers[$name].Add(@{ target = $target; supported = $supported })
                } catch {
                    # Ignore links whose metadata cannot be read without launching.
                } finally {
                    if ($link) { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($link); $link = $null }
                }
            }
        }
    } finally {
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell)
    }
    return $launchers
}
function RegisteredAppPath([string] $exe) {
    if (!$exe) { return }
    $base = [IO.Path]::GetFileName($exe)
    foreach ($prefix in @('HKCU:\Software','HKLM:\Software','HKLM:\Software\WOW6432Node')) {
        $target = LocalPath ([string](DefaultValue "$prefix\Microsoft\Windows\CurrentVersion\App Paths\$base"))
        if ($target -and $target -ieq $exe -and [IO.File]::Exists($target)) { return $target }
    }
}
function AppLaunchPath($item, [string] $location, [string] $iconExe, $links) {
    if (!$item.identity.StartsWith('arp:')) { return }
    $prefix = if ($location) { $location.TrimEnd([char]'\') + '\' }
    $name = LauncherName $item.name
    $matches = @(
        foreach ($link in $links[$name]) {
            if (($location -and ($link.target -ieq $location -or $link.target.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase))) -or
                ($iconExe -and $link.target -ieq $iconExe)) {
                $link
            }
        }
    )
    if ($matches.Count -gt 0) {
        if ($matches | Where-Object { !$_.supported }) { return }
        $distinct = @($matches.target | Sort-Object -Unique)
        if ($distinct.Count -eq 1) { return $distinct[0] }
        return
    }
    # DisplayIcon is not a launch instruction. Accept it only when Windows
    # also registered that exact executable as an App Paths entry.
    return RegisteredAppPath $iconExe
}
$startLaunchers = ReadStartLaunchers @(
    [Environment]::GetFolderPath('Programs'),
    [Environment]::GetFolderPath('CommonPrograms')
)
ReadRegisteredTypes
for ($index = 0; $index -lt $catalog.Count -and $elapsed.Elapsed.TotalSeconds -lt 26; $index++) {
    $item = $catalog[$index]
    $exe = ExeFrom $item.iconSource
    $item.exe = $exe
    $location = LocalPath $item.location
    $launch = AppLaunchPath $item $location $exe $startLaunchers
    $package = $null
    if ($location -and $item.packageFullName) {
        # Read only the installed manifest, never invoke activation.
        try {
            $manifest = Get-AppxPackageManifest -Package $item.packageFullName -ErrorAction Stop
            $package = PackageLaunch $location $manifest
        } catch {}
    }
    if (-not $location) { $location = $exe }
    $types = @(ExeTypes $exe)
    if ($exe -and $registered.ContainsKey($exe)) { $types += @($registered[$exe]) }
    if ($location -or $types.Count -gt 0 -or $launch -or $package) {
        $metadata = @{ index = $index; installPath = $location; extensions = @($types | Select-Object -First 32) }
        if ($launch) { $metadata.launchExecutable = $launch }
        if ($package) {
            $metadata.launchExecutable = $package.executable
            $metadata.packageActivationRequired = $package.needsActivation
        }
        WriteRow $metadata
    }
}
for ($index = 0; $index -lt $catalog.Count -and $elapsed.Elapsed.TotalSeconds -lt 29; $index++) {
    $item = $catalog[$index]
    $icon = $null
    if ($item.exe) {
        $icon = IconOf (LocalPath $item.exe)
    } elseif ($item.logo -and $item.logo.IsFile) {
        try {
            $logoPath = LocalPath $item.logo.LocalPath
            if ($logoPath -and ([IO.FileInfo]::new($logoPath)).Length -le 16384) {
                # Rust accepts only bounded, small PNG payloads.
                $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($logoPath))
                try {
                    $bytes = $reader.ReadBytes(16385)
                    if ($bytes.Length -le 16384) { $icon = [Convert]::ToBase64String($bytes) }
                } finally { $reader.Dispose() }
            }
        } catch {}
    }
    if ($icon) { WriteRow @{ index = $index; icon = $icon } }
}
WriteRow @{ done = $true }
