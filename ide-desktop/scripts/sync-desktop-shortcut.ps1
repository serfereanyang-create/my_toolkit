param(
  [string]$DesktopDirectory = [Environment]::GetFolderPath('Desktop'),
  [switch]$InspectOnly
)

$ErrorActionPreference = 'Stop'
$projectDirectory = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$launcherPath = Join-Path $projectDirectory 'YOYcode IDE.vbs'
$iconPath = Join-Path $projectDirectory 'resources/yoycode-app.ico'
$scriptHost = Join-Path $env:SystemRoot 'System32/wscript.exe'
$electronPath = Join-Path $projectDirectory 'node_modules/electron/dist/electron.exe'
foreach ($requiredFile in @($launcherPath, $iconPath, $scriptHost, $electronPath, (Join-Path $projectDirectory 'scripts/launch-latest.cjs'), (Join-Path $projectDirectory 'dist/index.html'))) {
  if (!(Test-Path -LiteralPath $requiredFile -PathType Leaf)) { throw "Shortcut dependency is missing: $requiredFile" }
}
if (!(Test-Path -LiteralPath $DesktopDirectory -PathType Container)) { throw "Desktop directory is missing: $DesktopDirectory" }
$shortcutPath = Join-Path ([IO.Path]::GetFullPath($DesktopDirectory)) 'YOYcode IDE.lnk'
$expectedArguments = '"' + $launcherPath + '"'
$expectedIcon = $iconPath + ',0'
$shell = New-Object -ComObject WScript.Shell
if ($InspectOnly -and !(Test-Path -LiteralPath $shortcutPath -PathType Leaf)) { throw "Desktop shortcut is missing: $shortcutPath" }
if (!$InspectOnly) {
  $shortcut = $shell.CreateShortcut($shortcutPath)
  $shortcut.TargetPath = $scriptHost
  $shortcut.Arguments = $expectedArguments
  $shortcut.WorkingDirectory = $projectDirectory
  $shortcut.IconLocation = $expectedIcon
  $shortcut.Description = 'YOYcode IDE - latest local build'
  $shortcut.Save()
}
# Read the saved .lnk back rather than accepting an in-memory assignment as success.
$saved = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcutPath)
if ($saved.TargetPath -ine $scriptHost -or $saved.Arguments -cne $expectedArguments -or $saved.WorkingDirectory -ine $projectDirectory -or $saved.IconLocation -ine $expectedIcon) {
  throw "Desktop shortcut does not match the current project: $shortcutPath"
}
[pscustomobject]@{
  ok = $true
  mode = $(if ($InspectOnly) { 'checked' } else { 'synced' })
  shortcut = $shortcutPath
  target = $saved.TargetPath
  arguments = $saved.Arguments
  workingDirectory = $saved.WorkingDirectory
  icon = $saved.IconLocation
  build = (Join-Path $projectDirectory 'dist/index.html')
} | ConvertTo-Json -Compress
