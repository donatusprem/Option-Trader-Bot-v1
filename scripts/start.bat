@echo off
title Nifty Options Trader v1
color 0A
echo.
echo  ╔═══════════════════════════════════════════╗
echo  ║     NIFTY OPTIONS TRADER v1.0             ║
echo  ║     Directional Call/Put Buying            ║
echo  ╚═══════════════════════════════════════════╝
echo.
echo  Starting system...
echo.

cd /d "%~dp0.."
node src/index.js

pause
