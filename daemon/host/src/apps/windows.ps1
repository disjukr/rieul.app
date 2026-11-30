$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Drawing
$elapsed = [Diagnostics.Stopwatch]::StartNew()
$catalog = New-Object 'System.Collections.Generic.List[object]'
$registered = @{}
$icons = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([StringComparer]::OrdinalIgnoreCase)
$fixed = New-Object 'System.Collections.Generic.Dictionary[string,bool]' ([StringComparer]::OrdinalIgnoreCase)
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
function AddApp([string] $name,[string] $path,[string] $exe,[string] $id) {
    if ($catalog.Count -ge 384 -or -not $path -or -not $name -or $name.Length -gt 256) { return }
    WriteRow @{ index = $catalog.Count; name = $name; path = $path; osAppId = $id }
    $catalog.Add(@{ path = $path; iconSource = $exe })
}
function WriteRow($row) {
    [Console]::WriteLine((ConvertTo-Json -InputObject $row -Depth 4 -Compress))
}
function AlreadyRepresented([string] $exe) {
    foreach ($item in $catalog) {
        if ($exe -eq $item.path -or $exe.StartsWith(($item.path.TrimEnd('\') + '\'),[StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
    return $false
}
function DefaultValue([string] $key) {
    $entry = Get-Item -LiteralPath $key -ErrorAction SilentlyContinue
    if ($null -ne $entry) { $entry.GetValue('') }
}
function ExeTypes([string] $exe) {
    if (-not $exe) { return }
    $base = [IO.Path]::GetFileName($exe)
    foreach ($class in @('HKCU:\Software\Classes','HKLM:\Software\Classes')) {
        $types = Get-Item -LiteralPath "$class\Applications\$base\SupportedTypes" -ErrorAction SilentlyContinue
        if ($null -ne $types) { $types.GetValueNames() }
    }
}

function ReadRegisteredTypes {
    foreach ($registryRoot in @('HKCU:\Software','HKLM:\Software','HKLM:\Software\WOW6432Node')) {
        $applications = Get-Item -LiteralPath "$registryRoot\RegisteredApplications"
        if ($null -eq $applications) { continue }
        foreach ($appName in ($applications.GetValueNames() | Select-Object -First 384)) {
            if ($elapsed.Elapsed.TotalSeconds -ge 18) { break }
            $capSubKey = [string] $applications.GetValue($appName)
            if ($capSubKey -notmatch '(?i)^Software\\[^:/*?]+$' -or $capSubKey -match '(?:^|\\)\.\.(?:\\|$)') { continue }
            $hive = $registryRoot.Substring(0,5)
            $capPath = "$hive\$capSubKey"
            $cap = Get-Item -LiteralPath $capPath
            $assoc = Get-Item -LiteralPath "$capPath\FileAssociations"
            if ($null -eq $cap -or $null -eq $assoc) { continue }
            $exe = ExeFrom ([string]$cap.GetValue('ApplicationIcon'))
            foreach ($extension in ($assoc.GetValueNames() | Select-Object -First 64)) {
                if ($elapsed.Elapsed.TotalSeconds -ge 18) { break }
                $progId = [string] $assoc.GetValue($extension)
                $handler = $exe
                if (-not $handler -and $progId -match '^[a-zA-Z0-9_.-]{1,256}$') {
                    foreach ($class in @('HKCU:\Software\Classes','HKLM:\Software\Classes')) {
                        $handler = ExeFrom ([string](DefaultValue "$class\$progId\shell\open\command"))
                        if ($handler) { break }
                    }
                }
                if ($handler) {
                    if (-not $registered.ContainsKey($handler)) { $registered[$handler] = @() }
                    $registered[$handler] += $extension
                }
            }
        }
    }
}

# Registry-backed installed applications. Only return a real installation
# path, falling back to a validated local executable when no directory is known.
$uninstallRoots = @(
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
)
foreach ($root in $uninstallRoots) {
    foreach ($entry in (Get-ChildItem -LiteralPath $root | Select-Object -First 750)) {
        if ($elapsed.Elapsed.TotalSeconds -ge 9) { break }
        $name = [string] $entry.GetValue('DisplayName')
        if (-not $name -or $entry.GetValue('SystemComponent') -eq 1 -or $entry.GetValue('ParentKeyName')) { continue }
        $exe = ExeFrom ([string]$entry.GetValue('DisplayIcon'))
        $location = LocalPath ([string]$entry.GetValue('InstallLocation'))
        if (-not $location) { $location = $exe }
        AddApp $name $location $exe $entry.PSChildName
    }
}

# App Paths provides a real executable even when the application has no
# uninstall entry (including programs registered only by the current user).
foreach ($root in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths','HKLM:\Software\Microsoft\Windows\CurrentVersion\App Paths','HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths')) {
    foreach ($entry in (Get-ChildItem -LiteralPath $root | Select-Object -First 384)) {
        if ($elapsed.Elapsed.TotalSeconds -ge 12) { break }
        $candidate = ExeFrom ([string] $entry.GetValue(''))
        if (-not $candidate) { continue }
        # Do not duplicate an app already represented by its discovered install directory.
        if (AlreadyRepresented $candidate) { continue }
        $name = [Diagnostics.FileVersionInfo]::GetVersionInfo($candidate).FileDescription
        if (-not $name) { $name = [IO.Path]::GetFileNameWithoutExtension($candidate) }
        AddApp $name $candidate $candidate $entry.PSChildName
    }
}

ReadRegisteredTypes
$associated = 0
function WriteAssociations([int] $index) {
    $exe = $catalog[$index].iconSource
    if (-not $exe) { return }
    $types = @(ExeTypes $exe)
    if ($registered.ContainsKey($exe)) { $types += @($registered[$exe]) }
    if ($types.Count -gt 0) {
        WriteRow @{ index = $index; extensions = @($types | Select-Object -First 32) }
    }
}
while ($associated -lt $catalog.Count -and $elapsed.Elapsed.TotalSeconds -lt 21) {
    WriteAssociations $associated
    $associated++
}

# Some installed Win32 apps publish only a Start Menu shortcut. Read the
# stored target string without resolving or invoking the shortcut. Ignore URL,
# virtual and network targets before opening any app metadata.
if ($catalog.Count -lt 384 -and $elapsed.Elapsed.TotalSeconds -lt 26) {
    $shortcutReader = New-Object -ComObject WScript.Shell
}
if ($shortcutReader) {
    $directories = New-Object 'System.Collections.Generic.Queue[object]'
    foreach ($folder in @('Programs', 'CommonPrograms')) {
        $root = LocalPath ([Environment]::GetFolderPath($folder))
        if ($root) { $directories.Enqueue(@($root, 0)) }
    }
    $checked = 0
    while ($directories.Count -gt 0 -and $checked -lt 1024 -and $catalog.Count -lt 384 -and $elapsed.Elapsed.TotalSeconds -lt 26) {
        $directory, $depth = $directories.Dequeue()
        foreach ($item in (Get-ChildItem -LiteralPath $directory | Select-Object -First 256)) {
            if ((++$checked) -gt 1024 -or $elapsed.Elapsed.TotalSeconds -ge 26) { break }
            if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
            if ($item.PSIsContainer) {
                if ($depth -lt 3 -and $directories.Count -lt 256) {
                    $directories.Enqueue(@($item.FullName, $depth + 1))
                }
                continue
            }
            if ($item.Extension -ne '.lnk' -or $item.Length -gt 131072 -or $item.BaseName -match '(?i)^uninstall\b') { continue }
            try {
                $link = $shortcutReader.CreateShortcut($item.FullName)
                $candidate = ExeFrom $link.TargetPath
            } catch { continue }
            if (-not $candidate -or (AlreadyRepresented $candidate)) { continue }
            AddApp $item.BaseName $candidate $candidate ''
        }
    }
}
while ($associated -lt $catalog.Count -and $elapsed.Elapsed.TotalSeconds -lt 27) {
    WriteAssociations $associated
    $associated++
}
for ($index = 0; $index -lt $catalog.Count -and $elapsed.Elapsed.TotalSeconds -lt 29; $index++) {
    $exe = $catalog[$index].iconSource
    if (-not $exe) { continue }
    $icon = IconOf (LocalPath $exe)
    if ($icon) { WriteRow @{ index = $index; icon = $icon } }
}
WriteRow @{ done = $true }
