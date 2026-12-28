# Собирает MangaLib.exe и кладёт его в корень проекта.
# Целевая папка cargo вынесена за пределы OneDrive, чтобы не синхронизировать
# тысячи промежуточных файлов сборки в облако.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$env:CARGO_TARGET_DIR = Join-Path $env:LOCALAPPDATA 'MangaLibDesktop\build'

cargo build --release --manifest-path (Join-Path $root 'src-tauri\Cargo.toml')
if ($LASTEXITCODE -ne 0) { throw "Сборка завершилась с ошибкой (код $LASTEXITCODE)" }

$exe = Join-Path $env:CARGO_TARGET_DIR 'release\MangaLib.exe'
Copy-Item $exe (Join-Path $root 'MangaLib.exe') -Force
Write-Host "Готово: $(Join-Path $root 'MangaLib.exe')" -ForegroundColor Green
