@echo off
chcp 65001 >nul
title Розсилка в групи WhatsApp
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Не знайдено програму Node.js. Зараз відкриється сайт для її завантаження.
  echo Встановіть версію LTS, перезавантажте комп'ютер і знову запустіть start.bat
  echo.
  start "" https://nodejs.org
  pause
  exit /b
)

if not exist node_modules (
  echo.
  echo Перший запуск: встановлюю потрібні компоненти. Це займе кілька хвилин...
  echo.
  set PUPPETEER_SKIP_DOWNLOAD=1
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo.
    echo Не вдалося встановити компоненти. Перевірте інтернет і запустіть start.bat ще раз.
    rmdir /s /q node_modules 2>nul
    pause
    exit /b
  )
)
set PUPPETEER_SKIP_DOWNLOAD=

node -e "process.exit(require('fs').existsSync(require('puppeteer').executablePath())?0:1)" >nul 2>nul
if errorlevel 1 (
  echo.
  echo Завантажую браузер для WhatsApp, приблизно 150 МБ. Це потрібно лише один раз...
  echo.
  call node node_modules\puppeteer\install.mjs
  if errorlevel 1 (
    echo.
    echo Схоже, попереднє завантаження браузера пошкоджене. Очищаю його і пробую ще раз...
    echo.
    rmdir /s /q "%USERPROFILE%\.cache\puppeteer" 2>nul
    call node node_modules\puppeteer\install.mjs
    if errorlevel 1 (
      echo.
      echo Не вдалося завантажити браузер. Можливо, його блокує антивірус.
      echo Програма спробує використати Chrome або Edge з цього комп'ютера.
    )
  )
)

echo.
node server.js
echo.
echo Програму зупинено.
pause
