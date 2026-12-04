@echo off
chcp 65001 >nul
title Crear Instalador EXE - SMART PLAYLIST AI STUDIO
cd /d "%~dp0"

echo ======================================================================
echo   CREADOR AUTOMATICO DE INSTALADOR WINDOWS (.EXE)
echo   SMART PLAYLIST AI STUDIO
echo ======================================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js no esta instalado en este equipo.
  echo.
  echo 1. Abre https://nodejs.org en tu navegador
  echo 2. Descarga el boton verde que dice "LTS"
  echo 3. Instala Node.js haciendo clic en Siguiente ^> Siguiente ^> Finalizar
  echo 4. Reinicia esta ventana y vuelve a hacer doble clic aqui.
  echo.
  pause
  exit /b 1
)

echo [1/5] Node.js y version detectados:
node -v
node -e "try{console.log('Version del proyecto:',require('./package.json').version);}catch{}"
echo.

echo [2/5] Cerrando ejecuciones previas y limpiando compilaciones anteriores...
taskkill /f /im "SMART PLAYLIST AI STUDIO.exe" >nul 2>nul
if exist "dist" rmdir /s /q "dist"
if exist "dist-electron" rmdir /s /q "dist-electron"
echo.

set "NODE_ENV=development"
set "npm_config_omit="
set "npm_config_production=false"

echo [3/5] Instalando dependencias actualizadas del proyecto (puede tardar 1-2 minutos)...
call npm install --include=dev --legacy-peer-deps
if errorlevel 1 (
  echo [ERROR] Fallo al instalar dependencias base. Verifica tu conexion a internet.
  pause
  exit /b 1
)

echo.
echo [4/5] Verificando empaquetador Electron para Windows...
call npm install -D --include=dev --legacy-peer-deps electron electron-builder
if errorlevel 1 (
  echo [ERROR] Fallo al instalar Electron / electron-builder.
  pause
  exit /b 1
)
if not exist "node_modules\electron-builder\package.json" (
  call npm install --no-save --include=dev --legacy-peer-deps electron electron-builder
)

echo.
echo [5/5] Compilando interfaz actualizada y generando instalador .EXE de Windows...
set "CSC_IDENTITY_AUTO_DISCOVERY=false"
call npm run build
if errorlevel 1 (
  echo [ERROR] No se pudo compilar la aplicacion web.
  pause
  exit /b 1
)
if exist "node_modules\.bin\electron-builder.cmd" (
  call "node_modules\.bin\electron-builder.cmd" --win nsis
) else (
  call npx --yes electron-builder --win nsis
)
if errorlevel 1 (
  echo [ERROR] No se pudo generar el instalador .EXE.
  pause
  exit /b 1
)

echo.
echo ======================================================================
echo   [LISTO] INSTALADOR .EXE ACTUALIZADO GENERADO CON EXITO!
echo   Carpeta de salida: %~dp0dist-electron
echo   Ejecuta el Setup .exe dentro de dist-electron para actualizar Windows.
echo ======================================================================
if exist "%~dp0dist-electron" start "" "%~dp0dist-electron"
pause
