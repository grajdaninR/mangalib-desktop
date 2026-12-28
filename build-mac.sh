#!/usr/bin/env bash
# Сборка MangaLib для macOS на самом Mac (запасной вариант, если GitHub Actions недоступен).
# Требует только Терминал: всё нужное (Rust, Tauri CLI) скрипт поставит сам.
#
#   ./build-mac.sh            → ./dist/MangaLib_1.1.0_universal.dmg
#
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$(pwd)"

echo "==> 1/5. Xcode Command Line Tools"
if ! xcode-select -p >/dev/null 2>&1; then
  xcode-select --install || true
  echo "Завершите установку инструментов Xcode и запустите скрипт снова." >&2
  exit 1
fi

echo "==> 2/5. Rust"
if ! command -v cargo >/dev/null 2>&1; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
  source "$HOME/.cargo/env"
fi
rustup target add aarch64-apple-darwin x86_64-apple-darwin

echo "==> 3/5. Tauri CLI"
if ! cargo tauri --version >/dev/null 2>&1; then
  cargo install tauri-cli --version "^2.0" --locked
fi

echo "==> 4/5. Сборка универсального приложения (Apple Silicon + Intel), 5–15 минут"
cargo tauri build --target universal-apple-darwin --bundles dmg

echo "==> 5/5. Готово"
DMG="$(ls -1 "$ROOT"/src-tauri/target/universal-apple-darwin/release/bundle/dmg/*.dmg | head -n 1)"
mkdir -p "$ROOT/dist"
cp "$DMG" "$ROOT/dist/"
echo "Установщик: $ROOT/dist/$(basename "$DMG")"
echo "Приложение: $ROOT/src-tauri/target/universal-apple-darwin/release/bundle/macos/MangaLib.app"
echo
echo "При первом запуске: правый клик по MangaLib → «Открыть» → «Открыть»."
echo "Если macOS не даёт открыть: xattr -cr /Applications/MangaLib.app"
