# Privacidad

yt-saver no tiene servidores propios y no envía datos a terceros.

- **Qué se envía**: las peticiones van a `www.youtube.com` (API interna
  `youtubei/v1/player`) y a las URLs de vídeo de `*.googlevideo.com`, igual
  que la propia pestaña de YouTube. Se envían las cabeceras habituales
  (cliente, versión, identificador de visitante público).
- **Qué se guarda en tu equipo**: los archivos descargados, el historial de
  trabajos y los ajustes en `chrome.storage.local`, y una copia del
  reproductor (`base.js`) en el almacenamiento de origen (OPFS) para no
  descargarlo de nuevo. Nada de eso sale del navegador.
- **Qué no se hace**: no se leen cookies de tu cuenta, no se pide inicio de
  sesión, no se ejecuta código de la página en la extensión (el reproductor se
  ejecuta aislado en un iframe sandbox) y no se recopilan analíticas.

Puedes borrar todos los datos de la extensión desde `chrome://extensions` →
*Detalles* → *Eliminar datos del sitio* o desinstalándola.
