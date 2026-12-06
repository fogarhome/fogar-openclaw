/**
 * Fuente única de los nombres de herramientas que conoce el plugin, por familia.
 *
 * OpenClaw exige declarar cada nombre en `contracts.tools` de `openclaw.plugin.json` (sin
 * comodines), así que una herramienta o familia nueva es una versión nueva del plugin. Un test
 * comprueba que el manifiesto coincide con esta lista. Las descripciones y los esquemas no van
 * aquí: llegan del aparato, por el gateway, en cada `fogar.catalog`.
 *
 * `ui` no la ofrece ningún aparato: la atiende el propio gateway (superficies de UI del chat,
 * `fogar.ui`). Para el plugin es una familia más.
 */

export const PLUGIN_VERSION = "0.3.0";

export const FAMILIES = {
  tv: [
    "tv_state",
    "tv_open",
    "tv_open_app",
    "tv_netflix",
    "tv_youtube",
    "tv_nav",
    "tv_media",
    "tv_volume",
    "tv_power",
    "tv_source",
    "tv_channel",
    "tv_spotify",
    "tv_key",
    "tv_type",
    "tv_links",
    "tv_click_text",
    "tv_click_at",
    "tv_screenshot",
    "tv_present",
    "tv_show_html",
    "tv_update",
    "tv_close",
    "tv_toast",
    "tv_activity",
    "tv_idle",
    "tv_admin_link",
    "tv_events",
  ],
  ui: ["ui_show"],
} as const satisfies Record<string, readonly string[]>;

export const ALL_NAMES: string[] = Object.values(FAMILIES).flat();
