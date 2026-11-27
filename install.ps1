# Nirvana Installer - Windows (PowerShell)
# Run: iwr -useb https://raw.githubusercontent.com/AndrausP/nirvana/main/install.ps1 | iex
# Keep this file ASCII-only: Windows PowerShell 5.1 reads a BOM-less .ps1 as ANSI, so a
# character like an em dash breaks parsing when the script is run with -File.

$ErrorActionPreference = "Stop"

$NIRVANA_VERSION = "2.2.0"
$SKILLS_DIR = "$HOME\.claude\skills"
$TEMPLATES_DIR = "$HOME\.claude\nirvana-templates"
$SKILLS = @("light", "bigtask", "smalltask", "reflect", "law", "path", "karma", "brain")
$TEMPLATE_FILES = @(
    "BEHAVIOR.md", "state.json",
    "docs/architecture.md", "docs/modules.md", "docs/decisions.md",
    "docs/knowledge/errors-aprendidos.md", "docs/knowledge/patterns.md", "docs/knowledge/business-rules.md",
    "docs/sprints/sprint-template.md", "docs/tasks/task-template.md",
    "agents/product-owner.md", "agents/tech-lead.md", "agents/architect.md",
    "agents/dev-backend.md", "agents/dev-frontend.md", "agents/designer.md",
    "agents/qa.md", "agents/reader.md", "agents/writer.md",
    "hooks/nirvana-banner.ps1", "hooks/nirvana-banner.sh",
    "neural/nirvana-memory.js",
    "neural/lib/embed.js",
    "neural/lib/extract.js",
    "neural/lib/graph.js",
    "neural/lib/memory.js",
    "neural/lib/pg.js",
    "neural/lib/plasticity.js",
    "neural/lib/recall.js",
    "neural/lib/security.js",
    "neural/lib/server.js",
    "neural/lib/store.js",
    "neural/lib/util.js",
    "neural/viewer/index.html",
    "neural/viewer/app.js",
    "neural/viewer/style.css"
)
$REPO_RAW = "https://raw.githubusercontent.com/AndrausP/nirvana/main"
# NIRVANA_REPO_RAW overrides the download source (CI serves the checked-out branch locally)
if ($env:NIRVANA_REPO_RAW) { $REPO_RAW = $env:NIRVANA_REPO_RAW }

# Windows PowerShell's "Set-Content -Encoding UTF8" writes a BOM, which breaks the
# shebang of .sh files and the frontmatter of .md files. Only .ps1 keeps the BOM:
# Windows PowerShell needs it to read non-ASCII characters as UTF-8.
function Write-Utf8File([string]$Path, [string]$Text) {
    $withBom = [IO.Path]::GetExtension($Path) -eq ".ps1"
    [IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding $withBom))
}

Write-Host ""
Write-Host "  Nirvana $NIRVANA_VERSION - Installer" -ForegroundColor Cyan
Write-Host "  ===================================" -ForegroundColor Cyan
Write-Host ""

# Check Claude Code is installed
$claudeCmd = Get-Command "claude" -ErrorAction SilentlyContinue
if (-not $claudeCmd) {
    Write-Host "  ERROR: Claude Code not found." -ForegroundColor Red
    Write-Host "  Install it first: https://claude.ai/code" -ForegroundColor Red
    exit 1
}

Write-Host "  Claude Code found." -ForegroundColor Green

# Create skills directory if it doesn't exist
if (-not (Test-Path $SKILLS_DIR)) {
    New-Item -ItemType Directory -Force -Path $SKILLS_DIR | Out-Null
    Write-Host "  Created $SKILLS_DIR" -ForegroundColor Yellow
}

# Install each skill
foreach ($skill in $SKILLS) {
    $skillDir = "$SKILLS_DIR\$skill"
    $skillFile = "$skillDir\SKILL.md"

    if (-not (Test-Path $skillDir)) {
        New-Item -ItemType Directory -Force -Path $skillDir | Out-Null
    }

    Write-Host "  Installing /$skill..." -ForegroundColor Gray

    try {
        $content = Invoke-WebRequest -Uri "$REPO_RAW/skills/$skill/SKILL.md" -UseBasicParsing
        Write-Utf8File $skillFile $content.Content
        Write-Host "  /$skill installed" -ForegroundColor Green
    } catch {
        Write-Host "  /$skill FAILED: $_" -ForegroundColor Red
        exit 1
    }
}

Write-Host ""

# Install templates (used by /light - must live outside the repo since /light
# runs inside arbitrary target projects, not inside the Nirvana repo)
if (-not (Test-Path $TEMPLATES_DIR)) {
    New-Item -ItemType Directory -Force -Path $TEMPLATES_DIR | Out-Null
}

foreach ($tpl in $TEMPLATE_FILES) {
    $tplPath = "$TEMPLATES_DIR\$($tpl -replace '/', '\')"
    $tplDir = Split-Path $tplPath -Parent
    if (-not (Test-Path $tplDir)) {
        New-Item -ItemType Directory -Force -Path $tplDir | Out-Null
    }

    Write-Host "  Installing template $tpl..." -ForegroundColor Gray

    try {
        $content = Invoke-WebRequest -Uri "$REPO_RAW/templates/$tpl" -UseBasicParsing
        Write-Utf8File $tplPath $content.Content
        Write-Host "  $tpl installed" -ForegroundColor Green
    } catch {
        Write-Host "  $tpl FAILED: $_" -ForegroundColor Red
        exit 1
    }
}

# Record installed version (read by update.ps1)
Write-Utf8File "$TEMPLATES_DIR\.nirvana-version" $NIRVANA_VERSION

Write-Host ""
Write-Host "  ===================================" -ForegroundColor Cyan
Write-Host "  Nirvana installed." -ForegroundColor Green
Write-Host ""
Write-Host "  Next step:" -ForegroundColor White
Write-Host "  1. Open Claude Code in your project"
Write-Host "  2. Type: /light"
Write-Host ""
