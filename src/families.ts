/**
 * Single source of the tool names the plugin knows, by family.
 *
 * OpenClaw requires every name in `contracts.tools` of `openclaw.plugin.json` (no wildcards), so a
 * new tool or family is a new plugin version. A test checks that the manifest matches this list.
 * Descriptions and schemas are not here: they come from the device, through the gateway, in every
 * `fogar.catalog`.
 *
 * No device offers `ha`: the gateway itself serves it (Home Assistant). To the plugin it is one more
 * family; its tools carry `check` in the catalog (the gateway decides every call).
 */

export const PLUGIN_VERSION = "0.6.0";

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
  ha: ["ha_overview", "ha_search", "ha_act"],
} as const satisfies Record<string, readonly string[]>;

export const ALL_NAMES: string[] = Object.values(FAMILIES).flat();
