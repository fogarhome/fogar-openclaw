---
name: fogar-ui
description: Mostrar en el chat de Fogar (panel web, app) preguntas con botones, aprobaciones, listas de pasos, tarjetas o texto con formato usando ui_show. Usar cuando una respuesta se entiende mejor con opciones para pulsar, un progreso por pasos o una tarjeta, en vez de solo texto.
---

# Superficies del chat (fogar-ui)

`ui_show` pinta una **superficie** en el chat de la conversación en la que estás: bloques `markdown`, `options` (pregunta con botones), `approval` (aprobar o rechazar), `steps` (pasos con estado) y `card` (título con un bloque dentro). La atiende el Fogar Gateway; cada aparato la pinta a su manera y los que no tienen pantalla no la ven.

## Cómo usarla

- **Vuelve al momento.** No esperes la respuesta dentro del turno: cuando la persona pulsa, te llega como un mensaje nuevo suyo, por ejemplo `«¿A qué hora reservo?» → 21:00`. Si en vez de pulsar escribe, es un mensaje normal.
- **Repite lo esencial en tu texto.** Los aparatos de voz no ven la superficie: tu respuesta escrita debe bastar sola («¿Reservo a las 14:00 o a las 21:00? Te dejo los botones»).
- **Actualizar:** otra `ui_show` con el mismo `surfaceId` reemplaza la anterior entera. Úsalo para ir marcando `steps` o para cambiar una pregunta.
- **Una sola línea** en preguntas, títulos y etiquetas (sin saltos de línea). Ids y `value` son internos: la persona nunca los ve.
- **Markdown:** negrita, cursiva, código, listas y enlaces `[texto](https://dominio/...)`. Nada de HTML, imágenes ni enlaces sueltos; escribe `a < b`, nunca `a<b`, `][`, `]:` ni `![`.

## Qué no es

- **Una aprobación no es una autorización.** La puede contestar cualquiera que escriba en la conversación, y no desbloquea ninguna herramienta. No la uses como permiso para algo irreversible ni para pagos.
- `invalid_args`: la superficie no cumple el contrato (bloque de más, línea con salto, enlace no `https`…). Corrígela o contesta solo con texto. `not_allowed`: aquí no se puede pintar (no es una conversación de Fogar).
