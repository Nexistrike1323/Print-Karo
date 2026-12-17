$ErrorActionPreference = 'Continue'
$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RootDir

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  PURAVI GRAPHICS - One-Time Shop Printer Setup (Windows)" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Host "[ERROR] Node.js is not installed on this computer." -ForegroundColor Red
  Write-Host "Install Node.js LTS from https://nodejs.org/ and run this setup again."
  exit 1
}

$bridgeDeps = @('express', 'multer', 'pdf-to-printer', 'dotenv')
$missingDeps = @($bridgeDeps | Where-Object { -not (Test-Path (Join-Path $RootDir "node_modules\$_")) })
if ($missingDeps.Count -gt 0) {
  Write-Host "Installing lightweight bridge packages (one time only)..." -ForegroundColor Yellow
  & npm.cmd install --omit=dev --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) {
    Write-Host "[ERROR] npm install failed." -ForegroundColor Red
    exit 1
  }
} else {
  Write-Host "Bridge packages already installed. Skipping npm install." -ForegroundColor Green
}

Write-Host "Scanning for physical Windows printers..." -ForegroundColor Yellow
$virtualPatterns = @(
  'OneNote',
  'Microsoft Print to PDF',
  'Microsoft XPS',
  'Fax',
  'Adobe PDF',
  'Foxit',
  'CutePDF',
  'PDFCreator'
)

$allPrinters = @(Get-CimInstance Win32_Printer -ErrorAction SilentlyContinue)
$physicalPrinters = @(
  $allPrinters | Where-Object {
    $name = $_.Name
    $isVirtual = $false
    foreach ($pat in $virtualPatterns) {
      if ($name -like "*$pat*") { $isVirtual = $true; break }
    }
    -not $isVirtual
  }
)

$defaultPrinter = "iR-ADV 4535"
if ($physicalPrinters.Count -gt 0) {
  $preferred = $physicalPrinters | Where-Object { $_.Name -match 'iR-ADV|Canon|Xerox|Ricoh|Kyocera|HP|Brother|Epson' } | Select-Object -First 1
  if (-not $preferred) { $preferred = $physicalPrinters | Where-Object { $_.Default } | Select-Object -First 1 }
  if (-not $preferred) { $preferred = $physicalPrinters | Select-Object -First 1 }
  $defaultPrinter = $preferred.Name

  Write-Host "Found physical printers:" -ForegroundColor Green
  for ($i = 0; $i -lt $physicalPrinters.Count; $i++) {
    $p = $physicalPrinters[$i]
    $mark = if ($p.Name -eq $defaultPrinter) { " [Recommended]" } else { "" }
    Write-Host ("  [{0}] {1}{2}" -f ($i + 1), $p.Name, $mark)
  }
} else {
  Write-Host "No physical printer detected automatically. Defaulting to: $defaultPrinter" -ForegroundColor Yellow
}

$printerInput = Read-Host "Press ENTER to use [$defaultPrinter], or type number / exact printer name"
$selectedPrinter = $defaultPrinter
if (-not [string]::IsNullOrWhiteSpace($printerInput)) {
  $idx = 0
  if ([int]::TryParse($printerInput.Trim(), [ref]$idx) -and $idx -ge 1 -and $idx -le $physicalPrinters.Count) {
    $selectedPrinter = $physicalPrinters[$idx - 1].Name
  } else {
    $selectedPrinter = $printerInput.Trim()
  }
}

$envBridgePath = Join-Path $RootDir ".env.bridge"
$existingSecret = ""
if (Test-Path $envBridgePath) {
  foreach ($line in Get-Content $envBridgePath) {
    if ($line -match '^\s*SHOP_PRINT_SECRET\s*=\s*(.+)\s*$') {
      $existingSecret = $Matches[1].Trim()
    }
  }
}

if ([string]::IsNullOrWhiteSpace($existingSecret)) {
  $bytes = New-Object byte[] 24
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($bytes)
  $existingSecret = -join ($bytes | ForEach-Object { $_.ToString("x2") })
}

$envLines = @(
  "BRIDGE_PORT=3001",
  "BRIDGE_HOST=127.0.0.1",
  "PRINTER_NAME=$selectedPrinter",
  "SHOP_PRINT_SECRET=$existingSecret"
) -join "`r`n"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($envBridgePath, $envLines + "`r`n", $utf8NoBom)
Write-Host "Saved .env.bridge for printer: $selectedPrinter" -ForegroundColor Green

Write-Host "Registering Windows Auto-Start task (runs silently on startup/login)..." -ForegroundColor Yellow
$vbsPath = Join-Path $RootDir "start-shop-bridge.vbs"
& schtasks.exe /Create /F /SC ONLOGON /RL HIGHEST /TN "PuraviGraphicsPrintBridge" /TR "wscript.exe `"$vbsPath`"" 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) {
  & schtasks.exe /Create /F /SC ONLOGON /TN "PuraviGraphicsPrintBridge" /TR "wscript.exe `"$vbsPath`"" 2>$null | Out-Null
}

Write-Host "Starting Shop Print Bridge in background..." -ForegroundColor Yellow
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like "*bridgeServer.mjs*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

Start-Process -FilePath "wscript.exe" -ArgumentList "`"$vbsPath`""
Start-Sleep -Seconds 2

try {
  $healthResp = Invoke-RestMethod -Uri "http://127.0.0.1:3001/health" -Headers @{ "x-print-secret" = $existingSecret } -TimeoutSec 4
  Write-Host ("Local Bridge Check: OK ({0} - {1})" -f $healthResp.printerName, $healthResp.status) -ForegroundColor Green
} catch {
  Write-Host "[WARNING] Local bridge did not respond on port 3001 yet. Check bridge.log for details." -ForegroundColor Yellow
}

$bridgeUrl = ""
$tailscaleCmd = Get-Command tailscale -ErrorAction SilentlyContinue
if ($tailscaleCmd) {
  Write-Host ""
  Write-Host "Checking Tailscale status..." -ForegroundColor Yellow
  $tsStatusRaw = ""
  try {
    $tsStatusRaw = (& tailscale status --json 2>$null) -join "`n"
  } catch {
    $tsStatusRaw = ""
  }

  $tsStatus = $null
  if (-not [string]::IsNullOrWhiteSpace($tsStatusRaw)) {
    try { $tsStatus = $tsStatusRaw | ConvertFrom-Json } catch { $tsStatus = $null }
  }

  if (-not $tsStatus -or $tsStatus.BackendState -ne "Running") {
    Write-Host "[ACTION NEEDED] Tailscale is not signed in yet." -ForegroundColor Yellow
    Write-Host "  1. Open Tailscale from the Windows system tray and sign in once."
    Write-Host "  2. Then run setup-shop-printer-once.bat again."
  } else {
    if ($tsStatus.Self -and $tsStatus.Self.DNSName) {
      $dns = ($tsStatus.Self.DNSName).TrimEnd('.')
      if ($dns) { $bridgeUrl = "https://$dns" }
    }

    Write-Host "Activating Tailscale Funnel on port 3001 (if prompted below, open the link once to enable Funnel)..." -ForegroundColor Yellow
    $funnelProc = Start-Process -FilePath "tailscale" -ArgumentList "funnel --bg 3001" -NoNewWindow -PassThru
    $finished = $funnelProc.WaitForExit(12000)
    if (-not $finished) {
      try { Stop-Process -Id $funnelProc.Id -Force -ErrorAction SilentlyContinue } catch {}
      Write-Host ""
      Write-Host "[NOTE] Tailscale Funnel is waiting for one-time approval in your Tailscale browser dashboard." -ForegroundColor Yellow
      Write-Host "After clicking Enable Funnel in your browser, run setup-shop-printer-once.bat once more." -ForegroundColor Yellow
    }

    if (-not [string]::IsNullOrWhiteSpace($bridgeUrl)) {
      try {
        $publicHealth = Invoke-RestMethod -Uri "$bridgeUrl/health" -Headers @{ "x-print-secret" = $existingSecret } -TimeoutSec 5
        Write-Host ("Public Tunnel Check: OK ({0})" -f $publicHealth.printerName) -ForegroundColor Green
      } catch {
        Write-Host "[WARNING] Funnel URL is $bridgeUrl - finish enabling Funnel once if it is not reachable yet." -ForegroundColor Yellow
      }
    }
  }
} else {
  Write-Host ""
  Write-Host "[ACTION NEEDED FOR PERMANENT URL]" -ForegroundColor Yellow
  Write-Host "Install Tailscale for Windows once: https://tailscale.com/download/windows"
  Write-Host "Sign in once, then run setup-shop-printer-once.bat again."
}

Write-Host ""
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  ONE-TIME VERCEL SETTINGS (Paste ONCE in Vercel Dashboard)" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
if (-not [string]::IsNullOrWhiteSpace($bridgeUrl)) {
  Write-Host "  SHOP_PRINT_BRIDGE_URL = $bridgeUrl" -ForegroundColor White
} else {
  Write-Host "  SHOP_PRINT_BRIDGE_URL = <your permanent https://...ts.net URL>" -ForegroundColor White
}
Write-Host "  SHOP_PRINT_SECRET     = $existingSecret" -ForegroundColor White
Write-Host "  DIRECT_PRINTER_NAME   = $selectedPrinter" -ForegroundColor White
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""
Write-Host "Paste those 3 variables in Vercel -> Settings -> Environment Variables and Redeploy once."
