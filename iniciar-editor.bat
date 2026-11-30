@echo off
REM Abre el editor OpenCut en http://localhost:3000
cd /d "%~dp0"
if not exist apps\web\.env.local copy apps\web\.env.example apps\web\.env.local
start "" http://localhost:3000/projects
bun run dev:web
