# fogar-openclaw

Plugin `fogar` de OpenClaw. Ofrece al agente las herramientas que los aparatos de Fogar (de momento la tele, familia `tv`) declaran al gateway de Fogar, y le pasa las llamadas al gateway. No tiene configuración ni secretos: todo llega por la conexión de operador que el gateway ya tiene con OpenClaw.

## Cómo funciona

- El gateway llama a cuatro métodos que registra el plugin (scope `operator.write`):
  - `fogar.hello` `{}` → `{version, families}`
  - `fogar.catalog` `{tools, audiences}` → `{ok: true}`
  - `fogar.nextCall` `{waitMs}` → `{call | null}` (espera larga, como mucho 55 s)
  - `fogar.result` `{callId, ok, result? | error, code?}` → `{ok: true}`
- En cada turno el plugin ofrece solo las herramientas conectadas que valen para esa conversación (`household`, o `person:<id>` si la conversación es de esa persona). El gateway lo vuelve a comprobar en cada llamada.
- Sin una espera larga del gateway en los últimos 60 s, el plugin no ofrece nada y una llamada devuelve `fogar_unavailable`. Una llamada se abandona a `timeout_s + 5` s con `timeout`.
- Los nombres de las herramientas van en `src/families.ts` (fuente única) y en `contracts.tools` de `openclaw.plugin.json` (un test comprueba que coinciden). Una herramienta nueva es una versión nueva del plugin.
- Trae la skill `fogar-tv` (`skills/fogar-tv/SKILL.md`).

## Desarrollo

```bash
npm install
npm test
npm run build
```

## Instalarlo a mano

En la máquina de OpenClaw (en green-house es producción: pregúntale antes a Sito).

```bash
npm install && npm run build
openclaw plugins install /ruta/a/fogar-openclaw
openclaw plugins inspect fogar --runtime
```

Después, `fogar-gw status` en el gateway debe decir «plugin Fogar v0.1.0 (tv)». Un agente con herramientas restringidas (`tools.allow`) no verá las `tv_*` hasta que se le permitan. Si la tele usaba el MCP `tv-canvas`, desactívalo para que no haya dos `tv_*`.
