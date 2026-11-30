# Editor de video IA (OpenCut + Claude)

Editor de video tipo CapCut (basado en [OpenCut classic](https://github.com/OpenCut-app/opencut-classic), licencia MIT)
con un **servidor MCP** para que Claude edite tus videos: cortar, quitar silencios o errores, poner textos,
subtítulos automáticos, música, formato 9:16 y exportar. Tú le hablas a Claude (escrito o con el micrófono)
y ves los cambios en vivo en el editor.

```
Tú (voz o texto) ──> Claude ──MCP──> apps/mcp (servidor local, puerto 4747) ──WebSocket──> Editor en Chrome
```

## 1. Instalar (una sola vez, Windows)

1. Instala **Git**: https://git-scm.com/download/win (todo “Siguiente”).
2. Instala **Bun**: abre PowerShell y pega:
   ```powershell
   powershell -c "irm bun.sh/install.ps1 | iex"
   ```
   Cierra y vuelve a abrir PowerShell.
3. Descarga el proyecto e instala sus dependencias:
   ```powershell
   cd $HOME
   git clone https://github.com/tdmb102026/editor-video-ia
   cd editor-video-ia
   bun install
   ```

## 2. Abrir el editor

Doble clic en **`iniciar-editor.bat`** (dentro de la carpeta `editor-video-ia`).
Se abre Chrome en http://localhost:3000/projects. Crea o abre un proyecto.
Deja esa ventana negra abierta mientras editas.

> Usa Chrome o Edge: el editor necesita WebGPU para ir rápido.

## 3. Conectar Claude

### Opción A: app de Claude (escritorio)

1. En la app: **Configuración → Desarrollador → Editar configuración**. Se abre `claude_desktop_config.json`.
2. Pega esto (cambia `TU_USUARIO` por tu usuario de Windows):
   ```json
   {
     "mcpServers": {
       "opencut": {
         "command": "C:\\Users\\TU_USUARIO\\.bun\\bin\\bun.exe",
         "args": ["run", "C:\\Users\\TU_USUARIO\\editor-video-ia\\apps\\mcp\\src\\server.ts"]
       }
     }
   }
   ```
   Si ya tenías otros servidores en `mcpServers`, agrega solo el bloque `"opencut"`.
3. Cierra la app de Claude por completo y vuelve a abrirla.

### Opción B: Claude Code (terminal)

```powershell
claude mcp add opencut -- bun run C:\Users\TU_USUARIO\editor-video-ia\apps\mcp\src\server.ts
```

Cuando el editor está abierto y Claude conectado, abajo a la izquierda del editor aparece
**“Claude conectado”** (y “Claude está editando…” mientras trabaja).

## 4. Usarlo

Háblale a Claude normal, con el micrófono de la app o escribiendo. Ejemplos:

- “Busca el último video que grabé en Descargas y ponlo en formato 9:16 para un Reel.”
- “Quítale los silencios y las partes donde me equivoco.”
- “Ponle subtítulos automáticos estilo TikTok, en mayúsculas.”
- “Agrega arriba el texto ‘OFERTA 50%’ en amarillo con fondo negro los primeros 3 segundos.”
- “Agrega la canción `C:\Users\...\Music\fondo.mp3` y bájale el volumen a -15 dB.”
- “Corta del segundo 12 al 15.” / “Deshaz eso.”
- “Exporta en alta calidad a `C:\Users\...\Videos\reel-final.mp4`.”

## Herramientas que tiene Claude

| Herramienta | Qué hace |
|---|---|
| `get_timeline` | Ve el proyecto: clips, textos, tiempos, formato |
| `list_media_files` | Busca videos, audios e imágenes en tu PC |
| `import_media` | Importa un archivo y lo pone en la línea de tiempo |
| `transcribe` | Transcribe el audio (Whisper, local) para encontrar silencios y errores |
| `delete_range` | Quita una parte del video y cierra el hueco |
| `split`, `delete_elements`, `move_element`, `set_duration` | Cortar, borrar, mover y alargar |
| `add_text`, `update_text` | Títulos y llamados a la acción |
| `auto_captions` | Subtítulos automáticos (estilos `tiktok`, `clasico`, `anuncio`) |
| `set_volume` | Volumen en dB o silenciar |
| `set_format` | 9:16, 4:5, 1:1, 16:9, 4:3 |
| `playback` | Reproducir, pausar, ir a un segundo |
| `undo`, `redo` | Deshacer y rehacer |
| `export_video` | Renderiza y guarda el MP4 en tu PC |

## Notas

- La primera vez que pides subtítulos o transcripción, el editor descarga el modelo de Whisper (unos minutos). Después funciona sin internet.
- Todo queda en tu computadora: los videos no se suben a ningún servidor.
- El puerto del servidor es el 4747. Si lo necesitas cambiar: variable `OPENCUT_MCP_PORT` en el MCP y `NEXT_PUBLIC_AGENT_BRIDGE_URL` en `apps/web/.env.local`.
- Prueba automática (Linux/Mac, con el editor corriendo): `bun run test:mcp-e2e ruta/al/video.mp4 carpeta-salida`.
