# yt-saver

Extensión de navegador (Chromium, Manifest V3) para **descargar vídeos de
YouTube**. Nació de este repositorio: el sitio de Jikan que había antes se
convirtió en la interfaz de la extensión, con los mismos tokens de diseño,
tipografías y recursos gráficos.

No hay servidores intermedios: el vídeo se pide directamente a YouTube y se
guarda en tu equipo.

```
┌──────────┐   mensajes    ┌────────────────┐   trabajo    ┌──────────────────┐
│  popup   │ ────────────► │ service worker │ ───────────► │ offscreen (OPFS) │
│ (UI)     │ ◄──────────── │ estado + dls   │ ◄─────────── │ + iframe sandbox │
└──────────┘               └────────────────┘              └──────────────────┘
```

## Instalación

1. `npm install && npm run build` (genera `dist/` y `yt-saver-extension.zip`).
2. En Chrome/Edge: `chrome://extensions` → *Modo de desarrollador* →
   *Cargar descomprimida* → carpeta `dist/`.
3. La extensión pide permisos de descargas, almacenamiento y offscreen, y solo
   actúa sobre `www.youtube.com`, `*.googlevideo.com` y `*.ytimg.com`.

Requisitos: Chrome/Edge 116 o superior (usa `chrome.runtime.getContexts`).
No requiere `webRequest`, ni servidores, ni cuentas.

## Cómo se usa

- Abre un vídeo de YouTube y pulsa el icono de la extensión.
- Se detecta el vídeo de la pestaña, se consultan las calidades disponibles y
  se elige la preferida (la inferior más cercana si la pedida no existe).
- Botón derecho sobre un vídeo o enlace → *Descargar este vídeo con yt-saver*.
- El popup se puede cerrar: la descarga sigue y el estado vive en el
  historial (también visible en Opciones).

## Cómo funciona

### 1. Formatos (`shared/innertube.js`)

Se consulta `youtubei/v1/player` con un cliente **visionOS 1.02** (devuelve
URLs directas sin *PO token* para casi todo). Si falla, se prueban
**android 21.26**, **iOS 21.26** y **web**. La calidad se elige por altura y se
comprueba que las pistas de vídeo y audio tengan URL resoluble.

### 2. Firma y parámetro `n` (`sandbox/`)

El reproductor de YouTube (`base.js`) cifra parte de los enlaces y aplica un
límite de velocidad con el parámetro `n`. La extensión **ejecuta el
reproductor completo una sola vez** dentro de un *iframe sandbox* de la
extensión (la CSP `sandbox` de MV3 permite `eval` ahí, y el contexto no tiene
acceso a la página ni a la extensión). Antes de cerrar su IIFE se inyecta un
*hook* que expone las funciones privadas de firma; después se les pasa una URL
ficticia con la firma y el `n` originales y se leen los valores ya descifrados
con `get("n")` / `get("sig")`.

Es el mismo camino que usa YouTube en la pestaña, pero sobre una copia del
reproductor y sin tocar la página real. El código se cachea en OPFS por
`pid` y se descarta cuando YouTube publica uno nuevo.

### 3. Descarga y unión (`offscreen/`)

El documento offscreen descarga en trozos de 8 MiB con `Range` (googlevideo
rechaza peticiones sin límite), escribe directamente en OPFS con
`FileSystemWritableFileStream` y sigue el progreso. Las calidades altas vienen
sin audio: se descarga la pista de audio por separado y se unen **sin
recodificar** con [mediabunny](https://mediabunny.dev) (copia de paquetes,
`fastStart: 'in-memory'`). El resultado se guarda con `chrome.downloads` desde
el service worker.

## Estructura

```
src/
  extension/
    build.mjs            compila SCSS + solver, copia recursos, escribe manifest y ZIP
    shared/
      protocol.js        mensajes, ajustes, itags, nombres de archivo
      innertube.js       clientes, formatos, selección, descargas por rangos, mux
      decipher.js        análisis del player (candidatos, IIFE, firma clásica)
      tokenizer.js       recorte de bloques con regex/cadenas/comentarios
      player.js          caché del player en OPFS
      chalkboard.js      registro de diagnóstico
    sandbox/
      solver.html/js     ejecución del player e inyección del hook
    offscreen/
      offscreen.html     documento invisible con DOM para el sandbox
      jobs.js            orquestación: formatos → descarga → mux → guardar
    background/
      service-worker.js  estado de trabajos, chrome.downloads, menús y modo auto
    popup/               interfaz: vídeo detectado, calidades y progreso
    options/             ajustes, historial y registro de diagnóstico
    vendor/mediabunny.js  bundle ESM (MPL-2.0)
  lib/                   tokens de diseño, fuentes e iconos
tools/
  preview.mjs            servidor local con shim de chrome para revisar la UI
  test-solver.mjs        prueba del solver con un base.js real (incluido)
  test-ui.mjs            carga popup y opciones en jsdom y valida el DOM
  preview-preload.js     shim de chrome.* con datos de ejemplo
```

## Desarrollo

| Comando | Qué hace |
| --- | --- |
| `npm run build` | compila a `dist/` y crea el ZIP |
| `npm run check` | igual, sin ZIP |
| `npm run dev` | recompila al guardar |
| `npm run preview` | `node tools/preview.mjs` → popup y opciones en el navegador |
| `npm test` | solver contra `tools/fixtures/base-2022.js` + interfaz en jsdom |
| `npm run zip` | empaqueta `dist/` en `yt-saver-extension.zip` |

El *fixture* es el reproductor de 2022 (1,9 MB). Con él la prueba espera
`n=ye` y `sig=654warGS`, y confirma que se resuelve por la función candidata,
no por la tabla clásica de operaciones.

## Audio MP3

En el popup puedes cambiar **Descargar como** a **Solo audio (MP3)**. La extensión
elige una pista de audio (prioriza AAC/MP4 cuando YouTube la ofrece), la descarga
al OPFS y la decodifica localmente con Web Audio antes de codificarla a MP3 a
192 kbps con `lamejs`. No se envía audio a un servicio externo. La conversión
requiere memoria proporcional a la duración; para archivos largos conviene
preferir MP4, que conserva el audio original sin recodificar.

El codificador `lamejs` es LGPL-3.0; su licencia se incluye en
`dist/licenses/lamejs-LICENSE.txt` al compilar.

## Referencias de diseño

Se contrastaron enfoques de seis proyectos públicos, sin copiar su código:

- [yt-dlp](https://github.com/yt-dlp/yt-dlp) y [youtube-dl](https://github.com/ytdl-org/youtube-dl): robustez ante fallos y separación entre extracción, formatos y descarga. En yt-saver esto se refleja en la validación estricta de rangos y reintentos acotados, y en mantener el extractor en `shared/`.
- [NewPipe](https://github.com/TeamNewPipe/NewPipe) y [NewPipeExtractor](https://github.com/TeamNewPipe/NewPipeExtractor): extracción local y responsabilidades separadas. La implementación continúa aislando el análisis de YouTube del trabajo de archivo.
- [Seal](https://github.com/JunkFood02/Seal): una interfaz sencilla sobre un motor de descarga, con opciones explícitas. Aquí se refleja en la selección directa entre vídeo y audio, manteniendo el trabajo pesado fuera del popup.
- [Cobalt](https://github.com/imputnet/cobalt): énfasis en privacidad y procesamiento sin retener contenido en un servidor propio. yt-saver mantiene descarga y conversión locales, sin backend.

Estos proyectos tienen alcances y arquitecturas distintos; la comparación es una
referencia de diseño, no una afirmación de paridad funcional.

## Privacidad

Sin servidores intermedios y sin analíticas. Detalle en [PRIVACY.md](PRIVACY.md).

## Límites conocidos

- Es un proyecto de aprendizaje: respeta los términos de YouTube y descarga
  solo contenido que puedas guardar.
- YouTube cambia el reproductor; si deja de resolver, hay que actualizar el
  *fixture* y los patrones de `decipher.js`.
- Los vídeos muy largos en 4K pueden ocupar varios GB: la descarga va a disco
  (OPFS), pero la unión con mediabunny se hace en memoria.
- Sin soporte para directos en curso ni para contenido con DRM.

## Licencias

- mediabunny: MPL-2.0 (`src/extension/vendor/mediabunny.js`).
- Inter (OFL) e IBM Plex Mono (OFL): `src/lib/assets/fonts/LICENSE.txt`.
