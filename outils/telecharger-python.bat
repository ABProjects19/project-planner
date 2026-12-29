@echo off
rem Telecharge le Python portable officiel (python.org) dans le dossier "python" de l'application.
rem A lancer une seule fois, seulement si le dossier "python" est absent.
setlocal
cd /d "%~dp0\.."
set VERSION=3.13.17
set URL=https://www.python.org/ftp/python/%VERSION%/python-%VERSION%-embed-amd64.zip

if exist "python\python.exe" (
    echo Le Python portable est deja present dans le dossier "python".
    pause
    exit /b 0
)

echo Telechargement de Python %VERSION% portable depuis python.org...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference='Stop'; Invoke-WebRequest -Uri '%URL%' -OutFile 'python-embed.zip'; Expand-Archive -Path 'python-embed.zip' -DestinationPath 'python' -Force; Remove-Item 'python-embed.zip'"
if errorlevel 1 (
    echo.
    echo Echec du telechargement. Verifie la connexion Internet ou le proxy de l'entreprise.
    pause
    exit /b 1
)
echo.
echo Termine. Tu peux maintenant lancer "lancer.bat".
pause
