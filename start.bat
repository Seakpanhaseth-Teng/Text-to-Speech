@echo off
rem Starts Local Narrator on http://localhost:5173 and opens it in your browser.
cd /d "%~dp0"
where python >nul 2>nul && (python serve.py %* & goto :eof)
where py >nul 2>nul && (py serve.py %* & goto :eof)
where npx >nul 2>nul && (echo Python not found - using Node instead. & npx --yes http-server -p 5173 -o --cors -c-1 & goto :eof)
echo Could not find Python or Node.js. Install Python from https://www.python.org/downloads/ and run this again.
pause
