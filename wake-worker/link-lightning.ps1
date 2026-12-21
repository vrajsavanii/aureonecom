param(
  [Parameter(Mandatory = $true)][string]$WorkerUrl,
  [Parameter(Mandatory = $true)][string]$WakePin
)

$ErrorActionPreference = "Stop"

# Required on Windows by lightning-cli 2026.12+
$env:HOME = $env:USERPROFILE
$loginFile = Join-Path $env:HOME ".lightning\login.json"

Write-Host "==> Linking personal Lightning CLI session..."
lightning login --no-keychain --no-browser

if (-not (Test-Path $loginFile)) {
  throw "Expected Lightning login file not found at $loginFile"
}

try {
  $payload = Get-Content -Path $loginFile -Raw -Encoding UTF8
  $seedUrl = ($WorkerUrl.TrimEnd("/")) + "/api/admin/seed-login"
  Write-Host "==> Seeding Durable Object at $seedUrl ..."
  $res = Invoke-RestMethod -Uri $seedUrl -Method Post -ContentType "application/json" -Headers @{ "X-Wake-Pin" = $WakePin } -Body $payload -TimeoutSec 30
  Write-Host "Seeded successfully! Studio phase: $($res.studio.phase)"
} finally {
  if (Test-Path $loginFile) {
    Remove-Item -Path $loginFile -Force
    Write-Host "==> Deleted local $loginFile (prevents double-refreshing single-use token)."
  }
}
