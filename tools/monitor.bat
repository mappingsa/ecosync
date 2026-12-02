@echo off
REM ==========================================================================
REM  FPE EcoSync - watch the serial output AND save it to a file.
REM
REM  The Arduino IDE cannot save its Serial Monitor, so a bench test that
REM  matters has to be copied out by hand - and the interesting part is always
REM  the bit that scrolled past.
REM
REM      monitor.bat              pick the port automatically
REM      monitor.bat COM9         force a port
REM      monitor.bat COM3 pad     names the log pad_<stamp>.txt
REM
REM  Logs land in tools\serial_logs\. Ctrl-C stops it.
REM
REM  CLOSE THE ARDUINO SERIAL MONITOR FIRST - only one program can hold a COM
REM  port, and the error you get if you forget does not say so clearly.
REM ==========================================================================

setlocal

cd /d "%~dp0"

where arduino-cli >nul 2>&1
if errorlevel 1 (
  echo [FATAL] arduino-cli is not on PATH.
  pause
  exit /b 1
)

set "PORT=%~1"
set "PORTFILE=%TEMP%\fpe_mon_ports.txt"
set "LASTFILE=%~dp0.last_port"

REM --------------------------------------------------------------------------
REM  Picking the port.
REM
REM  The board enumerates as COM9 on the laptop and COM3 on the desktop, and
REM  Windows reassigns numbers on a whim, so a hard-coded default is wrong half
REM  the time and which half keeps changing.
REM
REM  But "the first COM port arduino-cli lists" is wrong too, and that is what
REM  this used to do. On 1 Dec it picked COM5 - some other device, with nothing
REM  on it - and reported "Serial port busy" while the board sat on COM9. The
REM  list is sorted by number, not by which one is the board.
REM
REM  So, in order:
REM    1. a port passed on the command line
REM    2. the port the last successful flash actually used, if still attached
REM    3. a port arduino-cli RECOGNISES as an ESP32 - the row carries an FQBN,
REM       an unidentified device does not
REM    4. the first COM port, as before
REM    5. COM3
REM --------------------------------------------------------------------------
if not "%PORT%"=="" (
  echo   Port forced on the command line: %PORT%
  goto :haveport
)

arduino-cli board list > "%PORTFILE%" 2>nul

REM (2) whatever flash.bat last uploaded through, if it is still there.
set "LASTPORT="
if exist "%LASTFILE%" set /p LASTPORT=<"%LASTFILE%"
if not "%LASTPORT%"=="" (
  findstr /B /C:"%LASTPORT% " "%PORTFILE%" >nul 2>&1
  if not errorlevel 1 (
    set "PORT=%LASTPORT%"
    echo   Using the port the last flash used: %LASTPORT%
    goto :haveport
  )
)

REM (3) a row arduino-cli can name. An unknown device has no FQBN, so matching
REM     the core string skips it and lands on the board.
for /f "tokens=1" %%P in ('findstr /B /C:"COM" "%PORTFILE%" ^| findstr /I /C:"esp32"') do (
  if not defined PORT set "PORT=%%P"
)
if not "%PORT%"=="" (
  echo   Detected an ESP32 board on %PORT%
  goto :haveport
)

REM (4) anything at all.
for /f "tokens=1" %%P in ('findstr /B /C:"COM" "%PORTFILE%"') do (
  if not defined PORT set "PORT=%%P"
)
if not "%PORT%"=="" (
  echo   No board identified - falling back to the first port listed: %PORT%
  echo   If that is wrong:  monitor.bat COM9
  goto :haveport
)

echo   No COM port detected at all. Falling back to COM3 - if that is wrong,
echo   pass the right one:  monitor.bat COM9
echo.
set "PORT=COM3"

:haveport
set "TAG=%~2"
if "%TAG%"=="" set "TAG=serial"

if not exist "serial_logs" mkdir "serial_logs"

REM Sortable timestamp, locale-independent.
for /f %%T in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd-HHmmss"') do set "STAMP=%%T"
set "LOG=serial_logs\%TAG%_%STAMP%.txt"

echo.
echo   Port : %PORT%
echo   Log  : %LOG%
echo.
echo   Ctrl-C to stop.
echo.

powershell -NoProfile -Command ^
  "arduino-cli monitor -p %PORT% --config baudrate=115200 2>&1 | Tee-Object -FilePath '%LOG%'"

echo.
echo   Saved: %LOG%
echo.
pause
