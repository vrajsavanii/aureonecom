param(
  [Parameter(Mandatory = $true)]
  [string]$VmHost,

  [string]$KeyPath = "",
  [string]$RemoteDir = "~/aureonecom",
  [int]$Port = 22,
  [switch]$SkipMedia
)

$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Push-Location $repoRoot

try {
  $candidates = @(
    ".env",
    "accounts.local.json",
    "ig-accounts.local.json",
    "config.local.json",
    ".browser-profile",
    ".browser-profiles"
  )
  if (-not $SkipMedia) {
    $candidates += "out"
  }

  $existing = $candidates | Where-Object { Test-Path $_ }
  if (-not $existing) {
    throw "No local config, accounts, or browser state found to upload."
  }

  $tmpTar = Join-Path $env:TEMP ("aureon-state-" + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() + ".tar.gz")
  if (Test-Path $tmpTar) { Remove-Item $tmpTar -Force }

  Write-Host "==> Packing state ($($existing -join ', '))..."
  $tarArgs = @(
    "-czf", $tmpTar,
    "--exclude=Cache",
    "--exclude=Code Cache",
    "--exclude=GPUCache",
    "--exclude=GrShaderCache",
    "--exclude=ShaderCache",
    "--exclude=SingletonLock",
    "--exclude=SingletonSocket",
    "--exclude=SingletonCookie"
  ) + $existing

  & tar.exe @tarArgs
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to create state archive with tar.exe"
  }

  $sizeMb = [Math]::Round((Get-Item $tmpTar).Length / 1MB, 2)
  Write-Host "==> Archive ready ($sizeMb MB). Uploading to $VmHost..."

  $sshBase = @("-p", "$Port", "-o", "StrictHostKeyChecking=accept-new")
  $scpBase = @("-P", "$Port", "-o", "StrictHostKeyChecking=accept-new")
  if ($KeyPath) {
    $sshBase += @("-i", $KeyPath)
    $scpBase += @("-i", $KeyPath)
  }

  & scp @scpBase $tmpTar "${VmHost}:/tmp/aureon-state.tar.gz"
  if ($LASTEXITCODE -ne 0) { throw "scp upload failed" }

  Write-Host "==> Extracting on VM and restarting Aureon Studio service..."
  $remoteCmd = "mkdir -p $RemoteDir && tar -xzf /tmp/aureon-state.tar.gz -C $RemoteDir && rm -f /tmp/aureon-state.tar.gz && sudo systemctl restart aureon-studio && sleep 3 && curl -s http://127.0.0.1:4173/api/health"
  & ssh @sshBase $VmHost $remoteCmd
  if ($LASTEXITCODE -ne 0) { throw "Remote extract/restart failed" }

  Write-Host ""
  Write-Host "Migration complete! Your Cloud VM now runs 24/7 with your .env, Pixii sessions, and IG accounts."
  Write-Host "You can turn off your home PC and connect from Aureon Studio Mobile automatically."
} finally {
  if ($tmpTar -and (Test-Path $tmpTar)) { Remove-Item $tmpTar -Force -ErrorAction SilentlyContinue }
  Pop-Location
}
