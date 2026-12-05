param(
  [switch]$NoTunnel,
  [switch]$Seed
)

$ErrorActionPreference = "Continue"
$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RootDir

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "  UTS-TNE Room Booking Portal - Launcher" -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host ""

# Free ports 3000 and 5174 if already in use
foreach ($port in @(3000, 5174)) {
  $conns = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
  foreach ($c in $conns) {
    if ($c.OwningProcess -gt 0) {
      Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
    }
  }
}

$BackendDir = Join-Path $RootDir "backend"
$FrontendDir = Join-Path $RootDir "frontend"

# Preflight: backend needs a .env with DATABASE_URL and JWT_ACCESS_SECRET
$EnvFile = Join-Path $BackendDir ".env"
if (-not (Test-Path $EnvFile) -and -not (Test-Path (Join-Path $BackendDir ".env.local"))) {
  Write-Host "ERROR: backend\.env is missing. Copy backend\.env.example to backend\.env and fill in DATABASE_URL and JWT_ACCESS_SECRET." -ForegroundColor Red
  exit 1
}

# Preflight: install dependencies if missing
if (-not (Test-Path (Join-Path $BackendDir "node_modules"))) {
  Write-Host "Installing backend dependencies (pnpm install)..." -ForegroundColor Yellow
  Push-Location $BackendDir; pnpm install; Pop-Location
}
if (-not (Test-Path (Join-Path $FrontendDir "node_modules"))) {
  Write-Host "Installing frontend dependencies (npm ci)..." -ForegroundColor Yellow
  Push-Location $FrontendDir; npm ci; Pop-Location
}

# Preflight: generate the Prisma client (gitignored, so absent on fresh clones)
if (-not (Test-Path (Join-Path $BackendDir "src\generated\prisma\client.ts"))) {
  Write-Host "Generating Prisma client..." -ForegroundColor Yellow
  Push-Location $BackendDir; pnpm prisma:generate; Pop-Location
}

# Preflight: start the local Postgres container when .env points at localhost
$dbLine = Select-String -Path $EnvFile -Pattern '^DATABASE_URL=.*@(localhost|127\.0\.0\.1):5432' -ErrorAction SilentlyContinue
if ($dbLine -and (Get-Command docker -ErrorAction SilentlyContinue)) {
  docker info *> $null
  if ($LASTEXITCODE -ne 0) {
    Write-Host "WARNING: Docker is not running - start Docker Desktop so the local Postgres can start." -ForegroundColor Red
  } else {
    Write-Host "Starting local Postgres (docker compose)..." -ForegroundColor Yellow
    Push-Location $BackendDir; docker compose up -d --wait; pnpm db:deploy; Pop-Location
  }
}

# Optional: Run Prisma seed against the database in backend\.env
if ($Seed) {
  Write-Host "[0/3] Seeding Supabase database (Rooms 601, 602, 605 and accounts)..." -ForegroundColor Yellow
  Push-Location "$RootDir\backend"
  npx tsx prisma/seed.ts
  Pop-Location
  Write-Host ""
}

# 1. Start ExpressJS Backend on Port 3000
Write-Host "[1/3] Starting ExpressJS Backend (http://127.0.0.1:3000/api/v1)..." -ForegroundColor Green
Start-Process powershell.exe -WorkingDirectory $BackendDir -ArgumentList "-NoExit", "-Command", "pnpm start"

Start-Sleep -Seconds 2

# 2. Start Vite Frontend on Port 5174
Write-Host "[2/3] Starting Vite Frontend (http://127.0.0.1:5174)..." -ForegroundColor Green
Start-Process powershell.exe -WorkingDirectory $FrontendDir -ArgumentList "-NoExit", "-Command", "npm run dev -- --port 5174 --host 127.0.0.1 --strictPort"

Start-Sleep -Seconds 2

# 3. Start Cloudflare Tunnel (unless -NoTunnel is passed)
if (-not $NoTunnel) {
  $cf = Get-Command cloudflared -ErrorAction SilentlyContinue
  if ($null -ne $cf) {
    Write-Host "[3/3] Starting Cloudflare Tunnel -> http://127.0.0.1:5174 ..." -ForegroundColor Green
    Start-Process powershell.exe -WorkingDirectory $RootDir -ArgumentList "-NoExit", "-Command", "cloudflared tunnel --url http://127.0.0.1:5174"
  } else {
    Write-Host "[3/3] cloudflared not found in PATH - skipping tunnel." -ForegroundColor Yellow
  }
} else {
  Write-Host "[3/3] Skipping Cloudflare Tunnel (-NoTunnel)." -ForegroundColor Yellow
}

Write-Host ""
Write-Host "==========================================================" -ForegroundColor Cyan
$healthy = $false
for ($i = 0; $i -lt 20; $i++) {
  try { Invoke-RestMethod "http://127.0.0.1:3000/api/v1/health/ready" -TimeoutSec 2 | Out-Null; $healthy = $true; break } catch { Start-Sleep -Seconds 1 }
}
if ($healthy) { Write-Host "  All Services Activated!" -ForegroundColor Green }
else { Write-Host "  Backend did not become healthy - check the backend window for errors." -ForegroundColor Red }
Write-Host "----------------------------------------------------------"
Write-Host "  Local Portal : http://127.0.0.1:5174"
Write-Host "  Backend API  : http://127.0.0.1:3000/api/v1/health/ready"
Write-Host "  Public URL   : Check the Cloudflare Tunnel window for the *.trycloudflare.com link"
Write-Host "----------------------------------------------------------"
Write-Host "  Test Accounts:"
Write-Host "    Student 1  : student@tne.edu.vn"
Write-Host "    Student 2  : student2@tne.edu.vn"
Write-Host "    Manager    : manager@tne.edu.vn"
Write-Host "    Demo accounts require SEED_DEMO_USERS=true and use DEMO_PASSWORD in backend/.env."
Write-Host "    Bootstrap admin comes from ADMIN_EMAIL / ADMIN_PASSWORD in backend/.env."
Write-Host "==========================================================" -ForegroundColor Cyan
