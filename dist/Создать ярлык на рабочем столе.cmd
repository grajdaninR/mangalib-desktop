@echo off
rem Creates a desktop shortcut for the portable MangaLib.exe located next to this script.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p=(Resolve-Path (Join-Path '%~dp0' 'MangaLib.exe')).Path; $s=(New-Object -ComObject WScript.Shell).CreateShortcut([IO.Path]::Combine([Environment]::GetFolderPath('Desktop'),'MangaLib.lnk')); $s.TargetPath=$p; $s.WorkingDirectory=Split-Path $p; $s.IconLocation=$p; $s.Save()"
if errorlevel 1 (echo Shortcut was not created. Make sure MangaLib.exe is in the same folder.) else (echo OK: desktop shortcut created)
pause
