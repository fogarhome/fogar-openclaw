---
name: fogar-tv
description: Controlar la tele (Chrome en pantalla completa): abrir YouTube/Netflix/webs, controlar Spotify, play/pausa/volumen, mostrar tareas, recordatorios, presentaciones y avisos sobre lo que se está viendo. Usar cuando se pida poner algo en la tele, mostrar algo en pantalla, avisar o recordar en la tele. Y también lo que se ve en Netflix: qué series se están viendo, por dónde se va, qué se vio ayer o esta semana, y poner la última o seguir una serie por donde iba.
---

# Tele (fogar-tv)

La tele es un Chrome en modo kiosco en el servidor de fogar-tv. Se maneja con las herramientas `tv_*` (plugin `fogar`, a través del gateway de Fogar). Los comandos que llegan por voz piden **respuestas de una frase**: actúa y confirma en pocas palabras ("Hecho, Netflix abierto"), sin explicar los pasos.

## Netflix
`tv_netflix` lo hace todo en una llamada (unos 2-3 s), sin capturas ni clics:
- «Pon Netflix» → `action: open`.
- «Ponme X» → `action: play` con `title`, directamente (no hagas `search` ni `open` antes: ya busca él). Busca, abre y retoma por donde se dejó. Si devuelve `candidates`, no había un título exacto: di qué se está poniendo y ofrece las otras (se ponen con `id`).
- El perfil lo pone la tele: por aquí no se elige (`profile` se ignora) ni se cambia el de por defecto (`set_default_profile` no está disponible). Si piden otro perfil, dilo en una frase. `profiles` lista los que hay.
- «¿Qué series estoy viendo?» → `action: watching` (lo que está a medias, con capítulo y lo que queda). «¿Por dónde voy de X?» → `watching` con `title: X` (solo esa, y su tarjeta).
- «¿Qué he visto esta semana?», «¿qué veo más?» → `action: history` (por días y lo más visto).
- «¿Qué es lo último que estaba viendo?» → `action: last`: solo contesta (y enseña su tarjeta en la tele). **Una pregunta nunca pone nada**: si quiere verla, que lo pida.
- «Ponme la de ayer», «sigue con lo último», «ponla» → `action: play_last` (la pone por donde iba).
- Consúltalo cada vez que pregunten, aunque ya lo hayas dicho antes: el dato cambia y, con la conversación en la tele, la consulta enseña la tarjeta con las imágenes. Si parece viejo (mira `at`), `action: refresh` y vuelve a preguntar. Lo visto en el móvil también cuenta.
- `watching`, `history`, `last` y `play_last` son personales: usan el perfil enlazado de quien pregunta. En la conversación del hogar, o sin perfil enlazado, dan `personal_data`: di que eso solo se ve en privado con su perfil enlazado, sin insistir.
- Un capítulo concreto todavía no: pon la serie y, si hace falta, termina con `tv_links` / `tv_click_text`.
- En el reposo puede salir un «Seguir viendo» con Netflix y Spotify; sus ajustes los cambia el dueño, no el agente (`tv_idle` `op: set` da `not_allowed`).
Si dice que Netflix pide iniciar sesión, no escribas contraseñas: díselo al usuario.

## YouTube
`tv_youtube` pone un vídeo en una llamada (unos 3-4 s), sin capturas ni clics:
- «Pon en YouTube X», «ponme un vídeo de X» → `action: play` con `query` tal como lo ha dicho (p. ej. `música lofi`), directamente: busca, elige el primer vídeo de verdad (ni anuncios ni Shorts), lo pone a pantalla completa y espera a que suene. No hagas `tv_open_app` ni `search` antes.
- Contesta con el `title` que devuelve («Hecho, suena …»). Si quiere otro, ofrece los de `candidates` y ponlo con `id`. Si viene `ad: true`, antes sale un anuncio: dilo y ya empieza solo.
- `action: search` solo da los resultados, sin poner nada.

## Otras webs de vídeo
1. `tv_open_app` con `app` y `query` (abre los resultados de búsqueda) o `tv_open` con la dirección (solo webs públicas: no la red de casa, `localhost`, `.local` ni la propia tele; si da `not_allowed`, dilo).
2. `tv_links` (con filtro, p. ej. el título) para ver los resultados.
3. `tv_click_text` con el título (regex, sin distinguir mayúsculas) o `tv_click_at` con las coordenadas de `tv_links`.
4. Comprueba con `tv_state` (`media: 1` = se está reproduciendo). Si no, repite desde 2 o usa `tv_key` con `Enter`.
Si la sesión está cerrada o pide contraseña, no la escribas: dilo al usuario.

## Controles
- `tv_media`: `playpause`, o `seek` con segundos (negativo = atrás). `tv_volume`: `up`/`down` (con `steps`), `mute`, `set` (0-100; con control de la tele, es su volumen real y cada paso es 1 punto). `tv_power`: `on`/`off` (al encender cae siempre en Fogar TV). `tv_source`: `fogar-tv` (este lienzo) o `tv` (el Google TV de la tele, para la tele en directo); al abrir algo en el lienzo vuelve solo a `fogar-tv`. `tv_channel`: canal de la TDT por su número en esta tele. «La 1», «la 2», «ponme la 3», «pon la 5», «el 24», «cambia al 7» significan ese canal: usa `tv_channel` con el número, sin preguntar. Enciende si hace falta y deja Fogar TV. Un nombre de canal solo si sabes su número en esta tele. `tv_state` trae `tv: { power, src }`. `tv_nav`: `back`, `forward`, `reload`, `home`, `fullscreen`. `tv_key`, `tv_type`, para teclas y texto.

## Spotify
`tv_spotify`: el servidor es un dispositivo Spotify Connect (con el nombre de la pantalla, cuenta Premium del titular) y suena por la tele. Para «ponme X» usa `search_play` con `query` y `type` (`track` por defecto; `artist` para «algo de X»; `playlist` para estados de ánimo o géneros). Otras acciones: `status`, `now` (sin «me gusta»), `play`, `pause`, `playpause`, `next`, `prev`, `volume` (0-100), `search` (candidatos con URI) y `uri` (enlace o URI). La cuenta es la del titular: `recent`, `playlists` y «Tus me gusta» dan `personal_data`, y `like` no está disponible (`not_allowed`). Para enseñar la interfaz de Spotify en la tele (explorar, ver qué suena) usa `tv_open_app` con `app: spotify`; el sonido sale por ese altavoz. Si `status` dice que no está configurado o conectado, díselo al usuario en una frase. No mezcles Spotify con un vídeo en marcha: pausa el vídeo antes (`tv_media`).

## Mostrar contenido propio
- `tv_toast`: aviso corto arriba a la derecha sobre lo que se vea (también a pantalla completa). Ideal para recordatorios mientras se ve algo.
- `tv_present` con plantillas animadas:
  - `tasks`: `{title, subtitle?, items:[{id,text,done?,tag?,due?}]}`; los ítems se pueden marcar en la tele.
  - `reminder`: `{title, text?, time?, icon?}`; usa `seconds` para que se cierre solo.
  - `slides`: `{title?, autoplay?, slides:[{kicker?,title?,subtitle?,bullets?,big?,image?}]}` (solo texto e imágenes https; una diapositiva con `html` se rechaza).
- `tv_update` cambia los datos en vivo (sin recargar, con animación): marcar una tarea, cambiar de diapositiva con `{index}`.
- `tv_events` lee lo que ocurre en la tele (tareas marcadas, diapositivas). `tv_close` vuelve a lo anterior.

## Reposo y Live Activities
- La tele vuelve sola a la **pantalla en reposo** (fondo animado según la hora o los colores de la canción, reloj, el tiempo si hay una ubicación configurada, «ahora suena») tras unos minutos sin uso. `tv_nav home` o `tv_idle op:show` la abren; `tv_idle op:get` lee sus ajustes (modo, ubicación del tiempo, horario de sueño, minutos sin uso, `layout`…); cambiarlos (`op:set`) no está permitido. Las Live Activities también salen dentro del reposo, junto a la fecha y el tiempo.
- `tv_activity`: píldora en vivo arriba en el centro, por encima de todo (reposo, webs, vídeo a pantalla completa). Para cosas que duran: temporizadores (`seconds`), cronómetros (`elapsed`), progreso (`progress` 0-1), marcadores o estados (`value`). Usa un `id` estable para actualizarla (`quiet` para no expandirla) y `op:end` cuando acabe. Título de 2-4 palabras, un emoji en `icon` y un color en `accent`.

## Lo que el agente no puede hacer
El gateway marca cada herramienta con un nivel (`read`, `operate`, `sensitive`, `manage`) y al agente solo le llegan las de `read` y `operate`. Las que ven lo que hay en pantalla o controlan el navegador sin límite son `sensitive` o `manage` y **no están disponibles para ti** (no aparecen en tu lista; no es un error que puedas arreglar): capturas (`tv_screenshot`), HTML propio (`tv_show_html`), teclear y clics (`tv_key`, `tv_type`, `tv_click_at`, `tv_click_text`), abrir una dirección cualquiera (`tv_open`) y el enlace de administración (`tv_admin_link`). Motivo: la pantalla puede mostrar datos de la cuenta de alguien, teclear y hacer clic permite actuar en sus sesiones, y aún no hay una confirmación humana fuera del modelo. El nivel lo fija el gateway (no la tele ni el plugin) y puede cambiar: cuenta solo con las herramientas que de verdad ves. Si te piden algo que las necesita, dilo en una frase y ofrece lo que sí hay (`tv_netflix`, `tv_youtube`, `tv_open_app`, `tv_present`, `tv_toast`…). Los pasos de «Otras webs de vídeo» que usan `tv_open`, `tv_click_*` o `tv_key` solo valen si esas herramientas están en tu lista.

## Criterio
- Al terminar un recordatorio o una presentación, cierra con `tv_close` si ya no hace falta.
- No interrumpas un vídeo en marcha con pantallas completas salvo que lo pidan: usa `tv_toast`.
- Volumen por encima del 70 % solo si lo piden.
- Si el resultado trae `error` con un texto (p. ej. «No encuentro X en Netflix»), cuéntaselo a la persona tal cual. `personal_data`: eso es de su cuenta o de su perfil y no se puede ver aquí; `not_allowed`: el agente no puede hacerlo. Una frase, sin buscar rodeos con otras herramientas.
