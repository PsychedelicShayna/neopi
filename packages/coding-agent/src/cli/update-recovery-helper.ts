// Embedded verbatim in the compiled updater; only Windows PowerShell and .NET
// built-ins are needed to recover when the executable itself cannot be launched.
export const WINDOWS_RECOVERY_HELPER = String.raw`$ErrorActionPreference = 'Stop'
$target = $PSCommandPath.Substring(0, $PSCommandPath.Length - '.recover.ps1'.Length)
$parent = Split-Path -LiteralPath $target
$prefix = [IO.Path]::GetFileName($target) + '.update-transaction-'
$lock = $target + '.update-lock'
$marker = $null
function Regular([string]$p) {
  if (-not (Test-Path -LiteralPath $p)) { return $false }
  $item = Get-Item -LiteralPath $p -Force
  if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Unsafe recovery file: $p" }
  return $true
}
function Verified([string]$p, [string]$hash) {
  return ((Regular $p) -and ((Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant() -ceq $hash))
}
function Save($dir, $journal) {
  $tmp = Join-Path $dir 'manifest.tmp'
  $bytes = [Text.Encoding]::UTF8.GetBytes(($journal | ConvertTo-Json -Depth 5 -Compress))
  $stream = [IO.File]::Open($tmp, 'Create', 'Write', 'None')
  try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
  [IO.File]::Replace($tmp, (Join-Path $dir 'manifest.json'), [System.Management.Automation.Language.NullString]::Value)
}
function Retire([string]$p, [string]$dir) {
  [IO.File]::Move($p, (Join-Path $dir ('discard-' + [Guid]::NewGuid().ToString())))
}
function AgentLayoutRoot([string]$agent) {
  $agent = [IO.Path]::GetFullPath($agent)
  if ([IO.Path]::GetFileName($agent) -cne 'agent') { return $agent }
  $parent = [IO.Path]::GetDirectoryName($agent)
  $profiles = [IO.Path]::GetDirectoryName($parent)
  if ($profiles -and [IO.Path]::GetFileName($profiles) -ceq 'profiles') { return [IO.Path]::GetDirectoryName($profiles) }
  return $parent
}
function LayoutFloor($bases, $agents) {
  foreach ($base in $bases) {
    $agents += Join-Path $base 'agent'
    $profiles = Join-Path $base 'profiles'
    if (Test-Path -LiteralPath $profiles) {
      foreach ($profileDir in (Get-ChildItem -LiteralPath $profiles -Directory -Force)) {
        $agents += Join-Path $profileDir.FullName 'agent'
      }
    }
  }
  $floor = 0L
  foreach ($agent in $agents) {
    if (-not $agent) { continue }
    $file = Join-Path $agent 'definition-layout-version'
    if (Test-Path -LiteralPath $file) {
      if (-not (Regular $file)) { throw "Invalid definition layout marker: $file" }
      $text = [IO.File]::ReadAllText($file).Trim()
      if ($text -cnotmatch '^[1-9][0-9]*$' -or [long]$text -gt 9007199254740991) { throw "Invalid definition layout marker: $file" }
      $floor = [Math]::Max($floor, [long]$text)
    }
  }
  return $floor
}
function CanonicalLayoutRoot([string]$root) {
  # Resolve-Path leaves junctions and linked ancestors intact. Walk through
  # their targets using the filesystem provider available in PowerShell 5.1.
  $dir = [IO.Directory]::CreateDirectory($root)
  $suffix = [Collections.Generic.Stack[string]]::new()
  $links = 0
  while ($dir.Parent) {
    if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      $dest = (Get-Item -LiteralPath $dir.FullName -Force).Target
      if (-not $dest -or ++$links -gt 64) { throw "Cannot resolve layout root: $root" }
      $dir = [IO.DirectoryInfo]::new([IO.Path]::Combine($dir.Parent.FullName, [string]$dest))
    } else {
      $suffix.Push($dir.Name)
      $dir = $dir.Parent
    }
  }
  $resolved = $dir.FullName
  foreach ($part in $suffix) { $resolved = [IO.Path]::Combine($resolved, $part) }
  return $resolved
}
function ClaimLayout($root, $token) {
  $guard = Join-Path $root '.definition-layout-lock'
  $staging = $guard + '.claim-' + [Guid]::NewGuid().ToString()
  $null = New-Item -ItemType Directory -Path $staging
  try {
    [IO.File]::WriteAllText((Join-Path $staging $token), '{}')
    for ($i = 0; $i -lt 60; $i++) {
      try {
        [IO.Directory]::Move($staging, $guard)
        return (Join-Path $guard $token)
      } catch [IO.IOException] {
        if (Test-Path -LiteralPath $guard) {
          $item = Get-Item -LiteralPath $guard -Force
          if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe definition layout lock' }
          $owners = @(Get-ChildItem -LiteralPath $guard -Force)
          # Another spelling of this same directory (e.g. an 8.3 alias).
          if ($owners.Count -eq 1 -and $owners[0].Name -ceq $token) { return }
          if ($owners.Count -eq 1 -and $owners[0].Name -match '^(\d+)-[a-f0-9-]+\.owner$') {
            $ownerPid = [int]$Matches[1]
            if ($ownerPid -gt 0 -and -not (Get-Process -Id $ownerPid -ErrorAction SilentlyContinue)) {
              [IO.File]::Delete($owners[0].FullName)
              [IO.Directory]::Delete($guard)
            }
          } elseif ($owners.Count -eq 0 -and $item.LastWriteTimeUtc -lt [DateTime]::UtcNow.AddSeconds(-30)) {
            [IO.Directory]::Delete($guard)
          }
        }
        Start-Sleep -Milliseconds 25
      }
    }
    throw 'Timed out waiting for definition layout publication; retry recovery.'
  } finally {
    if ([IO.Directory]::Exists($staging)) {
      [IO.File]::Delete((Join-Path $staging $token))
      [IO.Directory]::Delete($staging)
    }
  }
}
try {
  if (Test-Path -LiteralPath $lock) {
    $lockItem = Get-Item -LiteralPath $lock -Force
    if (-not $lockItem.PSIsContainer -or ($lockItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe updater lock' }
    $owners = @(Get-ChildItem -LiteralPath $lock -Force)
    if ($owners.Count -ne 1 -or $owners[0].Name -notmatch '^(\d+)-[a-f0-9-]+\.owner$') { throw 'Incomplete updater lock; confirm no updater is running before manually removing it' }
    $ownerPid = [int]$Matches[1]
    if (Get-Process -Id $ownerPid -ErrorAction SilentlyContinue) { throw "Updater PID $ownerPid is still running" }
    [IO.File]::Delete($owners[0].FullName)
    [IO.Directory]::Delete($lock)
  }
  # Directory.CreateDirectory is not exclusive. New-Item without -Force is.
  $null = New-Item -ItemType Directory -Path $lock
  $marker = Join-Path $lock ($PID.ToString() + '-' + [Guid]::NewGuid().ToString() + '.owner')
  [IO.File]::WriteAllText($marker, '{}')
  foreach ($dir in @(Get-ChildItem -LiteralPath $parent -Directory -Force | Where-Object { $_.Name.StartsWith($prefix, [StringComparison]::Ordinal) })) {
    if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Unsafe recovery directory: $dir" }
    $manifest = Join-Path $dir.FullName 'manifest.json'
    if (-not (Regular $manifest)) {
      $initial = @(Get-ChildItem -LiteralPath $dir.FullName -Force)
      if (@($initial | Where-Object { $_.Name -ne 'manifest.tmp' }).Count -ne 0) { throw "Missing recovery journal: $manifest" }
      foreach ($file in $initial) { Remove-Item -LiteralPath $file.FullName -Force }
      [IO.Directory]::Delete($dir.FullName)
      Write-Output "Recovered Windows update journal (initializing): $($dir.FullName)"
      continue
    }
    try { $j = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json }
    catch { throw "Cannot read recovery journal $($manifest): $_" }
    if ($j.version -notin @(1, 2) -or $j.target -cne $target -or $j.platform -cne 'win32' -or $j.phase -notin @('staging', 'replace', 'promote', 'committed', 'rolled-back', 'retained') -or $j.hadPrevious -isnot [bool] -or $null -eq $j.windows -or $j.windows.sha256 -cnotmatch '^[a-f0-9]{64}$' -or $j.windows.originalSha256 -cnotmatch '^[a-f0-9]{64}$' -or ($j.hadPrevious -and $j.windows.previousSha256 -cnotmatch '^[a-f0-9]{64}$')) { throw "Invalid recovery journal: $manifest" }
    if ($j.phase -eq 'retained') { throw "Restart NeoPi to finish retaining the compatible executable. Keep $manifest." }
    $old = $target + '.old'
    $new = $target + '.new'
    $previous = $target + '.previous'
    $saved = Join-Path $dir.FullName 'previous'
    $phase = $j.phase
    if ($phase -in @('replace', 'promote')) {
      # Restore the old generation conservatively; never execute journal data.
      if (Verified $old $j.windows.originalSha256) {
        # All named profiles are included under each base. External overrides
        # also participate in the same publication claims as the JS updater.
        $config = if ($env:PI_CONFIG_DIR) { $env:PI_CONFIG_DIR } else { '.omp' }
        $bases = @((Join-Path $HOME $config), $j.layout.baseConfigRoot) | Where-Object { $_ }
        $agents = @($env:PI_CODING_AGENT_DIR, $j.layout.agentDir)
        $roots = @($bases)
        foreach ($agent in $agents) { if ($agent) { $roots += AgentLayoutRoot $agent } }
        $canonical = [Collections.Generic.SortedSet[string]]::new([StringComparer]::Ordinal)
        foreach ($root in $roots) { $null = $canonical.Add((CanonicalLayoutRoot $root)) }
        $token = $PID.ToString() + '-' + [Guid]::NewGuid().ToString() + '.owner'
        $leases = @()
        try {
          foreach ($root in $canonical) {
            $lease = ClaimLayout $root $token
            if ($lease) { $leases += $lease }
          }
          $floor = LayoutFloor $bases $agents
          if ($floor -gt 0 -and ($j.layout.originalSha256 -cne $j.windows.originalSha256 -or $j.layout.originalSupport -notmatch '^[1-9][0-9]*$' -or [long]$j.layout.originalSupport -lt $floor)) {
            # A v1 helper must never replay this refused transaction.
            if ($j.version -eq 1) { $j.version = 2; Save $dir.FullName $j }
            if (-not (Regular $target) -and $j.layout.installed.sha256 -ceq $j.windows.sha256 -and $j.layout.installed.support -match '^[1-9][0-9]*$' -and [long]$j.layout.installed.support -ge $floor -and (Verified $new $j.windows.sha256)) {
              [IO.File]::Move($new, $target)
              Write-Output "Recovered compatible executable; restart NeoPi to retain the journal: $manifest"
              continue
            }
            throw "Refusing recovery below definition layout $floor. Retaining the installed image and $manifest."
          }
          if (Regular $target) {
            if (-not (Verified $target $j.windows.sha256) -and -not (Verified $target $j.windows.originalSha256)) { throw 'Current executable changed; retaining recovery images' }
            Retire $target $dir.FullName
          }
          [IO.File]::Move($old, $target)
          Write-Output "Restored interrupted Windows executable replacement: $target"
        } finally {
          foreach ($lease in $leases) {
            [IO.File]::Delete($lease)
            [IO.Directory]::Delete([IO.Path]::GetDirectoryName($lease))
          }
        }
      } elseif ((Regular $old) -or -not (Verified $target $j.windows.originalSha256)) {
        throw "No verified original image. Retain $old and $new for manual recovery."
      }
      if (Regular $saved) {
        if (-not $j.hadPrevious -or -not (Verified $saved $j.windows.previousSha256)) { throw 'Saved previous image failed verification' }
        if (Regular $previous) { Retire $previous $dir.FullName }
        $restore = Join-Path $dir.FullName ('restore-' + [Guid]::NewGuid().ToString())
        [IO.File]::Copy($saved, $restore, $false)
        [IO.File]::Move($restore, $previous)
      } elseif (-not $j.hadPrevious -and (Regular $previous)) {
        if (-not (Verified $previous $j.windows.originalSha256)) { throw 'Previous image changed; retaining it' }
        Retire $previous $dir.FullName
      }
      if (Regular $new) {
        if (-not (Verified $new $j.windows.sha256)) { throw 'Staged image changed; retain it' }
        [IO.File]::Move($new, (Join-Path $dir.FullName 'staged-leftover'))
      }
      $j.phase = 'rolled-back'
      Save $dir.FullName $j
    }
    try {
      if ($j.phase -eq 'committed' -and -not $j.windows.detached) {
        $retired = Join-Path $dir.FullName 'original'
        if (-not (Regular $retired) -and (Regular $old)) {
          if (-not (Verified $old $j.windows.originalSha256)) { throw 'Old image changed; retain it' }
          [IO.File]::Move($old, $retired)
        }
        $j.windows | Add-Member -NotePropertyName detached -NotePropertyValue $true -Force
        Save $dir.FullName $j
      }
      foreach ($file in @(Get-ChildItem -LiteralPath $dir.FullName -Force | Where-Object { $_.Name -ne 'manifest.json' })) { Remove-Item -LiteralPath $file.FullName -Recurse -Force }
      [IO.File]::Delete($manifest)
      [IO.Directory]::Delete($dir.FullName)
      Write-Output "Recovered Windows update journal ($phase): $($dir.FullName)"
    } catch { Write-Output "Recovery completed; cleanup retained for a later launch: $($dir.FullName): $_" }
  }
} finally {
  if ($null -ne $marker) {
    [IO.File]::Delete($marker)
    [IO.Directory]::Delete($lock)
  }
}
`;
