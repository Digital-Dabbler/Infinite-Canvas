@echo off
rem Infinite Canvas launcher: opens the console panel in your default browser.
rem The console only remote-controls the service; closing it leaves main.py running.
cd /d "%~dp0"
start "" wscript.exe "%~dp0tools\launcher\open-console.vbs"
