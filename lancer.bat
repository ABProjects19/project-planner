@echo off
rem Lance l'application Project Planner (double-clic).
rem Utilise le Python portable du dossier "python" s'il existe, sinon le Python installe sur le PC.
title Project Planner
cd /d "%~dp0"

if exist "python\python.exe" (
    "python\python.exe" app\server.py %*
    goto fin
)

where py >nul 2>nul
if %errorlevel%==0 (
    py -3 app\server.py %*
    goto fin
)

where python >nul 2>nul
if %errorlevel%==0 (
    python app\server.py %*
    goto fin
)

echo.
echo  Python est introuvable.
echo  Lance "outils\telecharger-python.bat" (une seule fois, connexion Internet requise),
echo  ou copie le dossier "python" depuis une autre installation de l'application.
echo.

:fin
echo.
echo  Application arretee.
pause
