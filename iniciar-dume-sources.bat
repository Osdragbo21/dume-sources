@echo off
chcp 65001 >nul
title Dume Sources - Modo Completo (Puerto 4780)
cd /d "%~dp0"

:: Asegurar que Tailscale y el túnel Funnel estén activos
tailscale status >nul 2>&1
if not %errorlevel%==0 (
    echo Conectando Tailscale...
    tailscale up
)
tailscale funnel --bg 4780 >nul 2>&1

:: Evitar abrir dos instancias en el mismo puerto
netstat -ano | findstr ":4780 " | findstr "LISTENING" >nul
if %errorlevel%==0 (
    echo [OK] dume-sources ya esta activo en el puerto 4780.
    echo Tunel: https://nitro.tail182aec.ts.net
    echo.
    pause
    exit /b
)

:: Compilar automaticamente si falta la carpeta dist
if not exist "dist" (
    echo Compilando dume-sources...
    call npm run build
)

echo ========================================================
echo   Dume Sources activo en puerto 4780
echo   URL Funnel: https://nitro.tail182aec.ts.net
echo   Cierra esta ventana para apagar el Modo Completo.
echo ========================================================
echo.

call npm start

echo.
echo El servidor se detuvo.
pause