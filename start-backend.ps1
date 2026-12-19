#!/usr/bin/env pwsh
Set-Location "D:\Ia voice discord\VoiceStudio"
& .\.venv\Scripts\python.exe -m uvicorn main:app --app-dir backend --host 127.0.0.1 --port 3900