# fogar-openclaw

`fogar` plugin for OpenClaw. It gives the agent the tools that Fogar devices (for now the TV, family `tv`) declare to the Fogar gateway, and passes the calls on to the gateway. It stores no secrets: everything arrives over the operator connection the gateway already has with OpenClaw. Its only config is the gateway's device id (see "Configuration").

## How it works

- The gateway calls four methods that the plugin registers (scope `operator.write`, and only from the `gatewayDeviceId` device; any other client gets `FORBIDDEN`):
  - `fogar.hello` `{}` → `{version, families, capabilities}` (`capabilities`: `["sensitive_approval", "call_check"]`; `call_check` since 0.6.0)
  - `fogar.catalog` `{tools, audiences}` → `{ok: true}`
  - `fogar.nextCall` `{waitMs, catalogAware?}` → `{call | null, needCatalog?}` (long wait, at most 25 s: a larger `waitMs` is trimmed). With `catalogAware: true`, an instance without a catalog (OpenClaw just started) answers `needCatalog: true`: the first time right away and then on every response, without cutting the wait short. The gateway must send `fogar.catalog` again. Without `catalogAware`, everything works as before.
  - `fogar.result` `{callId, ok, result? | error, code?}` → `{ok: true}`
  - Errors: `FORBIDDEN` with `details.reason` `not_gateway` | `not_configured`; `INVALID_REQUEST` with `details.reason` `invalid_catalog` | `invalid_result` | `unknown_call`.
- Limits: a catalog of more than 256 tools or 1000 audiences is rejected whole (the previous one stays); at most 4 `fogar.nextCall` waits open at a time (the others answer `{call: null}` immediately); a repeated name is offered once. A device's tool is not offered (the rest of the catalog is) if its `input_schema` is over 16 KiB or uses anything but the gateway's list of simple keywords (no `pattern`, `$ref`, `uniqueItems`, nested combinators…, at most 6 levels and 32 properties, `required` or `enum` values per node): OpenClaw validates the agent's arguments with that schema in its own process. The gateway's own families (`ha`, `reminders`) are not checked.
- On each turn the plugin offers only the connected tools that apply to that conversation (`household`, or `person:<id>` if the conversation belongs to that person). The gateway checks again on every call.
- Levels (the gateway's authorization ADR): each catalog tool may carry `level` (`read` | `operate` | `sensitive` | `manage`, the effective one after the gateway's floor). The plugin never offers `manage` nor an unknown `level` (it fails closed). A `sensitive` tool is offered, but before it runs the `before_tool_call` hook asks OpenClaw for a native approval (`severity: critical`, `allow-once` or `deny`, 2 min) showing what that call will do and then the tool's description, within the 500 characters the gateway shows: each argument on its own line, `"name": value` as JSON with invisible, control and bidi characters escaped, those the tool's schema declares first and sharing the room among themselves, the others after them, marked as not declared, with only printable ASCII shown as is in their names; an argument that does not fit its share is cut with its full length and a short fingerprint, the ones with no room left are counted, and the text then starts by saying it was cut. The gateway brings it to the Fogar chat and runs the call only if a person approved it, acting as that person. The gateway sends `sensitive` tools only to a plugin whose `fogar.hello` lists `sensitive_approval`. Without `level` (gateway ≤ 5.3) everything works as before. `audiences` is still plain text only (`household` | `person:<id>`). The gateway still decides on every call: this is the second barrier.
- If there has been no long wait from the gateway in the last 60 s, the plugin offers nothing and a call returns `fogar_unavailable`. A call is abandoned after `timeout_s + 5` s with `timeout`.
- If the gateway's connection closes while it has `fogar.nextCall` waits open (OpenClaw aborts the connection's `client.connectionSignal`), the gateway counts as gone at once: the plugin stops offering tools and new or queued calls return `fogar_unavailable`, with no 60 s wait. A call already handed to the gateway still ends in its answer or in `timeout`. A `fogar.nextCall` that arrives on a connection that is already closed gets `{call: null}`, takes nothing from the queue and does not count as a wait.
- Tool names live in `src/families.ts` (single source of truth) and in `contracts.tools` of `openclaw.plugin.json` (a test checks that they match). A new tool means a new version of the plugin.
- It ships the `fogar-tv` skill (`skills/fogar-tv/SKILL.md`).
- Family `ha` (`ha_overview`, `ha_search`, `ha_act`, since 0.6.0): control of the home through Home Assistant. No device offers it: the gateway serves it itself, and only announces it if the plugin knows it. Family `ui` (`ui_show`) and the `fogar-ui` skill were removed in 0.6.0.
- Family `reminders` (`reminder_set`, `reminder_list`, `reminder_cancel`, since 0.7.0): the gateway's own timers and reminders. Like `ha`, the gateway serves it itself.
- OpenClaw's `automations` tool (alias `cron`), since 0.7.0: in a conversation that is offered `reminder_set` right now, a `before_tool_call` hook allows only the actions that read, run or remove existing jobs (`status`, `list`, `get`, `run`, `runs`, `remove`) and those a running job uses on itself (`scratch_get`, `scratch_set`, `record_result`, `next_check`; OpenClaw refuses them outside that run), and blocks every other one, known or not (`plan`, `add`, `update`, `wake`, `bind`…), telling the agent to use `reminder_set`. Any other conversation, or one without `reminder_set`, is untouched. It does not cover `openclaw automations` run from a shell. An agent with restricted tools (`tools.allow`) must be allowed the `reminder_*` tools too: the plugin cannot see that restriction and blocks all the same.
- OpenClaw's session tools: in Fogar's household conversation (the one of the TV, where a guest may speak) a `before_tool_call` hook blocks `sessions`, `sessions_create`, `sessions_list`, `sessions_history`, `sessions_search`, `sessions_send`, `sessions_spawn`, `sessions_yield`, `session_status`, `session_project`, `subagents`, `agents_wait` `conversations_list`/`_send`/`_turn` and `presence` (people and their devices), whatever OpenClaw's `tools.sessions` settings say (the gateway still applies `visibility: self`; this is the second barrier). The household conversation is the one the gateway announces as `household`, or any Fogar key (`agent:<agent>:fogar-<id>`) it has not announced (after a restart, without a gateway or without `gatewayDeviceId`); a person's private conversation (`person:<id>`) and every other OpenClaw conversation are untouched. The hook matcher takes exact names: the test reads OpenClaw's `group:sessions` and fails on a new tool there.
- The household conversation allows only Fogar's tools, `web_search` and `web_fetch` (what an agent closed by the gateway has), plus the controls of OpenClaw's Tool Search (`tool_search`, `tool_describe`, `dispatch_action`, which runs each tool through the same hooks under its own name). A `before_tool_call` hook with no matcher blocks every other tool there (files, shell, memory, `message`, `agents_list`, `automations`, other plugins'…), whatever the agent's own tool settings are. Private conversations and the rest of OpenClaw are untouched; in a private conversation `automations` keeps the rule above.
- Call checks (`call_check`, since 0.6.0): a catalog tool may carry `"check": true` (the gateway only sends those to a plugin whose `fogar.hello` lists `call_check`; a `check` that is present and not `false` counts as `true`). Before such a tool runs, the `before_tool_call` hook puts a message `{callId, kind: "check", tool, args, sessionKey, agentId, runId, toolCallId}` on the `fogar.nextCall` queue (normal calls carry no `kind`) and waits up to 10 s (OpenClaw's hook timeout is 15 s) for `fogar.result` `{callId, ok: true, result: {decision: "allow" | "approval" | "deny", title?, description?, reason?}}`. `allow` → no decision. `approval` → a native approval (`severity: critical`, `allow-once` or `deny`, 2 min) with the gateway's `title` (≤ 80) and `description` (≤ 512). Anything else (`deny`, `ok: false`, an odd shape, no answer within 10 s, gateway offline, plugin closed, tool call cancelled) blocks the call with a generic reason (the gateway's `reason` only if it is short, single-line text); the arguments are never echoed. A tool with both `check` and `level: sensitive` follows the check. When the call then runs, the gateway decides again.
- It reloads without waiting for turns to finish (`reload.turnHandover` in the manifest): each turn stops at its next model step and continues with the new version. The old instance finishes its admitted calls (a tool in progress); the open `fogar.nextCall` waits are answered through `respond` and are not admitted work, so the reload does not wait for them. When it is unmounted (`onDispose`) it answers the open waits with `{call: null}` and closes whatever is left: with `fogar_unavailable` what was still queued, and with `timeout` what the gateway had already picked up (it may still run it). The new instance inherits the last valid catalog and the time of the last wait (in process memory, `globalThis`), so the turn keeps its tools. After OpenClaw restarts there is nothing to inherit and `needCatalog` is used.

## Security

- The Fogar gateway is the only client allowed. Through the four methods the plugin collects the agent's calls (including the arguments of private conversations) and answers them, so every request is checked against `client.connect.device.id`, which OpenClaw verifies when the client connects (it is derived from the device's public key and signed). Without `gatewayDeviceId` the plugin fails closed: it rejects the methods and offers no tools.
- Tool arguments and results are kept in the OpenClaw transcript, like those of any tool. The plugin does not send them to any log.

## Configuration

`plugins.entries.fogar.config.gatewayDeviceId`: the OpenClaw device id of the gateway (64 hex characters, the SHA-256 of its Ed25519 public key).

How to get it:

- On the gateway (always works): the `device_id` field of `<base>/data/openclaw-device.json`, and only that field (`jq -r .device_id <base>/data/openclaw-device.json`). The file also holds the private key: never copy it whole.
- In OpenClaw: `openclaw devices list --json`, the `deviceId` of the device shown as `fogar-gateway` (its `displayName`). The gateway only appears there if OpenClaw approved it as a device (OpenClaw on another machine). With OpenClaw on the same machine it connects with the shared token and is not listed.

With the gateway and OpenClaw on the same machine (default base `~/.fogar-gateway`), one command sets it, and the plugin picks it up without restarting OpenClaw:

```bash
openclaw config set plugins.entries.fogar.config.gatewayDeviceId "$(jq -r .device_id ~/.fogar-gateway/data/openclaw-device.json)"
```

It ends up in the config as:

```json5
{ plugins: { entries: { fogar: { config: { gatewayDeviceId: "<64 hex>" } } } } }
```

If the gateway loses its identity (file deleted or unusable), it changes id or connects without one, and the plugin rejects it until this value is updated. `fogar-gw status` will show it as an error, not as "plugin not installed".

## Development

```bash
npm ci --ignore-scripts
npm test
npm run build
```

## Releases

Releases are cut by `.github/workflows/release.yml` (the shared release workflow of `fogarhome/.github`) when merged to `main`, based on the commit type: `feat:` bumps the minor version and `fix:` the patch; `docs:`, `ci:`, `chore:` and `test:` do not cut a release. The skill is part of the product: a change in `skills/` that must reach OpenClaw goes as `feat(skill):` or `fix(skill):`, not `docs(skill):`. The version is never changed by hand: the release writes it to `package.json`, its lock file, `openclaw.plugin.json` and `PLUGIN_VERSION` (`src/families.ts`), and a test checks that they match.

Each release uploads `fogarhome-openclaw-plugin-fogar-<version>.tgz` (from `npm pack`, with `dist/` inside), `SHA256SUMS` and a provenance attestation. To install it (each step only if the previous one passed; the attestation must come from the shared release workflow run on `main`):

```bash
gh release download v<version> -R fogarhome/fogar-openclaw &&
  sha256sum -c SHA256SUMS &&
  gh attestation verify fogarhome-openclaw-plugin-fogar-<version>.tgz -R fogarhome/fogar-openclaw \
    --signer-workflow fogarhome/.github/.github/workflows/release.yml --source-ref refs/heads/main &&
  openclaw plugins install npm-pack:./fogarhome-openclaw-plugin-fogar-<version>.tgz --force
```

## Manual installation

On the OpenClaw machine (if it is production, warn whoever administers it first). Repo: https://github.com/fogarhome/fogar-openclaw

```bash
git clone https://github.com/fogarhome/fogar-openclaw.git && cd fogar-openclaw
npm ci --ignore-scripts && npm run build
openclaw plugins install "$PWD"
# and gatewayDeviceId in plugins.entries.fogar.config (see "Configuration")
openclaw plugins inspect fogar --runtime
```

Then `fogar-gw status` on the gateway should show "plugin Fogar v<version> (tv, ha, reminders)" within about a minute (for example `plugin Fogar v0.7.0 (tv, ha, reminders)`). An agent with restricted tools (`tools.allow`) will not see the `tv_*` tools until they are allowed. If the TV used the `tv-canvas` MCP, disable it so there are not two `tv_*` tools.
