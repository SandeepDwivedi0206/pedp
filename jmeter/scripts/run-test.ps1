<#
.SYNOPSIS
  PEDP Apache JMeter Load Test Runner for Windows PowerShell.

.DESCRIPTION
  Executes a whitelisted JMeter scenario inside the isolated Docker JMeter
  container (`docker compose --profile jmeter run --rm jmeter ...`) against
  the PEDP Sample Billing API and generates JTL results + HTML Dashboard.

.EXAMPLE
  .\jmeter\scripts\run-test.ps1 -Scenario smoke
.EXAMPLE
  .\jmeter\scripts\run-test.ps1 -Scenario load -Users 50 -RampUp 30 -Duration 300
.EXAMPLE
  .\jmeter\scripts\run-test.ps1 -Scenario billing-workflow -Users 25 -Duration 60 -ExtraProps @("-JWEIGHT_FINANCIAL_REPORT=30")
#>
[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [ValidateSet("smoke", "load", "stress", "spike", "endurance", "billing-workflow")]
  [string]$Scenario = "smoke",

  [int]$Users = 0,
  [int]$RampUp = 0,
  [int]$Duration = 0,
  [int]$ThinkTimeMs = -1,
  [string]$TargetHost = "backend",
  [int]$TargetPort = 3001,
  [string[]]$ExtraProps = @(),
  [switch]$Build
)

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..")

Push-Location $RepoRoot
try {
  if ($Build) {
    Write-Host "[pedp-jmeter] Building JMeter container image..." -ForegroundColor Cyan
    docker compose --profile jmeter build jmeter
  }

  $ComposeArgs = @(
    "compose", "--profile", "jmeter", "run", "--rm",
    "-e", "TARGET_HOST=$TargetHost",
    "-e", "TARGET_PORT=$TargetPort"
  )

  if ($Users -gt 0) { $ComposeArgs += @("-e", "USERS=$Users") }
  if ($RampUp -gt 0) { $ComposeArgs += @("-e", "RAMP_UP=$RampUp") }
  if ($Duration -gt 0) { $ComposeArgs += @("-e", "DURATION=$Duration") }
  if ($ThinkTimeMs -ge 0) { $ComposeArgs += @("-e", "THINK_TIME_MS=$ThinkTimeMs") }

  $ComposeArgs += @("jmeter", $Scenario)
  if ($ExtraProps.Count -gt 0) {
    $ComposeArgs += $ExtraProps
  }

  Write-Host "[pedp-jmeter] Executing: docker $($ComposeArgs -join ' ')" -ForegroundColor Cyan
  & docker @ComposeArgs
  exit $LASTEXITCODE
}
finally {
  Pop-Location
}
