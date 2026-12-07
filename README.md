# fogar-openclaw

Plugin `fogar` de OpenClaw. Ofrece al agente las herramientas que los aparatos de Fogar (de momento la tele, familia `tv`) declaran al gateway de Fogar, y le pasa las llamadas al gateway. No guarda secretos: todo llega por la conexión de operador que el gateway ya tiene con OpenClaw. Su única config es el id de dispositivo del gateway (ver «Configuración»).

## Cómo funciona

- El gateway llama a cuatro métodos que registra el plugin (scope `operator.write`, y solo desde el dispositivo `gatewayDeviceId`; cualquier otro cliente recibe `FORBIDDEN`):
  - `fogar.hello` `{}` → `{version, families, capabilities}` (`capabilities`: `["sensitive_approval"]` since 0.5.0)
  - `fogar.catalog` `{tools, audiences}` → `{ok: true}`
  - `fogar.nextCall` `{waitMs, catalogAware?}` → `{call | null, needCatalog?}` (espera larga, como mucho 25 s: un `waitMs` mayor se recorta). Con `catalogAware: true`, una instancia sin catálogo (OpenClaw recién arrancado) responde `needCatalog: true`: la primera vez en el acto y después en cada respuesta, sin cortar la espera. El gateway debe volver a mandar `fogar.catalog`. Sin `catalogAware`, todo sigue igual que antes.
  - `fogar.result` `{callId, ok, result? | error, code?}` → `{ok: true}`
  - Errores: `FORBIDDEN` con `details.reason` `not_gateway` | `not_configured`; `INVALID_REQUEST` con `details.reason` `invalid_catalog` | `invalid_result` | `unknown_call`.
- Límites: un catálogo de más de 256 herramientas o 1000 audiencias se rechaza entero (queda el anterior); como mucho 4 esperas `fogar.nextCall` abiertas (las demás contestan `{call: null}` al momento); un nombre repetido se ofrece una vez.
- En cada turno el plugin ofrece solo las herramientas conectadas que valen para esa conversación (`household`, o `person:<id>` si la conversación es de esa persona). El gateway lo vuelve a comprobar en cada llamada.
- Levels (the gateway's authorization ADR): each catalog tool may carry `level` (`read` | `operate` | `sensitive` | `manage`, the effective one after the gateway's floor). The plugin never offers `manage` nor an unknown `level` (fails closed). A `sensitive` tool is offered, but before it runs the `before_tool_call` hook asks OpenClaw for a native approval (`severity: critical`, `allow-once` or `deny`, 2 min) with the tool's name and description, never its arguments. The gateway brings it to the Fogar chat and runs the call only if a person approved it, as that person; the gateway sends `sensitive` tools only to a plugin whose `fogar.hello` lists `sensitive_approval`. Sin `level` (gateway ≤ 5.3) todo sigue como antes. `audiences` sigue siendo solo texto (`household` | `person:<id>`). El gateway decide igualmente en cada llamada: esto es la segunda barrera.
- Sin una espera larga del gateway en los últimos 60 s, el plugin no ofrece nada y una llamada devuelve `fogar_unavailable`. Una llamada se abandona a `timeout_s + 5` s con `timeout`.
- Los nombres de las herramientas van en `src/families.ts` (fuente única) y en `contracts.tools` de `openclaw.plugin.json` (un test comprueba que coinciden). Una herramienta nueva es una versión nueva del plugin.
- Trae la skill `fogar-tv` (`skills/fogar-tv/SKILL.md`).
- Familia `ui` (`ui_show`): superficies del chat (preguntas con botones, pasos, tarjetas). No la ofrece ningún aparato: la atiende el propio gateway, que solo la anuncia si el plugin la conoce. Skill `fogar-ui`.
- Se recarga sin esperar a que acaben los turnos (`reload.turnHandover` en el manifiesto): cada turno se para en su siguiente paso del modelo y sigue con la versión nueva. La instancia vieja termina sus llamadas admitidas (una herramienta en curso y las esperas abiertas, ≤ 25 s) y al desmontarse (`onDispose`) cierra lo que quede con `fogar_unavailable`. La nueva hereda el último catálogo válido y la hora de la última espera (en memoria del proceso, `globalThis`), así que el turno sigue con sus herramientas. Tras reiniciar OpenClaw no hay nada que heredar y se usa `needCatalog`.

## Seguridad

- El gateway de Fogar es el único cliente admitido. Con los cuatro métodos se recogen las llamadas del agente (con los argumentos de conversaciones privadas) y se contestan, así que cada petición se compara con `client.connect.device.id`, que OpenClaw verifica al conectar (sale de la clave pública del dispositivo y va firmado). Sin `gatewayDeviceId` el plugin falla cerrado: rechaza los métodos y no ofrece herramientas.
- Los argumentos y resultados de las herramientas quedan en el transcript de OpenClaw, como los de cualquier herramienta. El plugin no los manda a ningún log.

## Configuración

`plugins.entries.fogar.config.gatewayDeviceId`: el id de dispositivo de OpenClaw del gateway (64 caracteres hex, SHA-256 de su clave pública Ed25519).

Cómo sacarlo (cualquiera de los dos):

- En OpenClaw: `openclaw devices list --json`, el `deviceId` del dispositivo que se muestra como `fogar-gateway` (su `displayName`).
- En el gateway: el campo `device_id` de `<base>/data/openclaw-device.json`, solo ese campo (`jq -r .device_id <base>/data/openclaw-device.json`): el fichero también guarda la clave privada, no lo copies entero.

```json5
{ plugins: { entries: { fogar: { config: { gatewayDeviceId: "<64 hex>" } } } } }
```

Si el gateway pierde su identidad (fichero borrado o inservible), cambia de id o conecta sin ella, y el plugin lo rechaza hasta que se actualice este valor: `fogar-gw status` lo verá como error, no como «plugin no instalado».

## Desarrollo

```bash
npm ci --ignore-scripts
npm test
npm run build
```

## Releases

Las saca `.github/workflows/release.yml` (release común de `fogarhome/.github`) al mergear en `main`, según el tipo de commit: `feat:` sube la menor y `fix:` el parche; `docs:`, `ci:`, `chore:` y `test:` no sacan versión. La skill es producto: un cambio en `skills/` que deba llegar a OpenClaw va como `feat(skill):` o `fix(skill):`, no `docs(skill):`. La versión no se cambia a mano: la release la escribe en `package.json`, su lock, `openclaw.plugin.json` y `PLUGIN_VERSION` (`src/families.ts`), y un test comprueba que coinciden.

Cada release sube `fogarhome-openclaw-plugin-fogar-<versión>.tgz` (de `npm pack`, con `dist/` dentro), `SHA256SUMS` y una attestation de procedencia. Para instalarla:

```bash
gh release download v<versión> -R fogarhome/fogar-openclaw
sha256sum -c SHA256SUMS
gh attestation verify fogarhome-openclaw-plugin-fogar-<versión>.tgz -R fogarhome/fogar-openclaw --signer-repo fogarhome/.github
openclaw plugins install npm-pack:./fogarhome-openclaw-plugin-fogar-<versión>.tgz --force
```

## Instalarlo a mano

En la máquina de OpenClaw (si es producción, avisa antes a quien la administre). Repo: https://github.com/fogarhome/fogar-openclaw

```bash
git clone https://github.com/fogarhome/fogar-openclaw.git && cd fogar-openclaw
npm ci --ignore-scripts && npm run build
openclaw plugins install "$PWD"
# y gatewayDeviceId en plugins.entries.fogar.config (ver «Configuración»)
openclaw plugins inspect fogar --runtime
```

Después, `fogar-gw status` en el gateway debe decir «plugin Fogar v0.2.0 (tv)». Un agente con herramientas restringidas (`tools.allow`) no verá las `tv_*` hasta que se le permitan. Si la tele usaba el MCP `tv-canvas`, desactívalo para que no haya dos `tv_*`.
