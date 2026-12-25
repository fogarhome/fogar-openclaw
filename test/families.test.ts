import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ALL_NAMES, FAMILIES, PLUGIN_VERSION } from "../src/families.js";

const json = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const manifest = json("../openclaw.plugin.json");
const pkg = json("../package.json");

describe("families", () => {
  it("families matches manifest", () => {
    expect(manifest.id).toBe("fogar");
    expect(manifest.contracts.tools).toEqual(ALL_NAMES);
    expect(manifest.activation.onStartup).toBe(true);
    // Recarga sin esperar a que acaben los turnos: si falta, OpenClaw no puede cambiar el plugin
    // mientras haya un turno de agente en marcha (2026-12-06).
    expect(manifest.reload).toEqual({ turnHandover: true });
    expect(pkg.openclaw.extensions).toEqual(["./dist/index.js"]);
  });

  it("tv has the 27 tools of fogar-tv, no duplicates", () => {
    expect(FAMILIES.tv).toHaveLength(27);
    expect(new Set(ALL_NAMES).size).toBe(ALL_NAMES.length);
    expect(FAMILIES.tv.every((n) => /^tv_[a-z_]+$/.test(n))).toBe(true);
  });

  it("ha is the gateway's own family; ui_show is gone", () => {
    expect(FAMILIES.ha).toEqual(["ha_overview", "ha_search", "ha_act"]);
    expect(FAMILIES).not.toHaveProperty("ui");
    expect(ALL_NAMES).not.toContain("ui_show");
    expect(manifest.contracts.tools).not.toContain("ui_show");
    expect(existsSync(new URL("../skills/fogar-ui", import.meta.url))).toBe(false);
  });

  it("reminders is the gateway's own family", () => {
    expect(FAMILIES.reminders).toEqual(["reminder_set", "reminder_list", "reminder_cancel"]);
  });

  it("one version everywhere", () => {
    expect(PLUGIN_VERSION).toBe(pkg.version);
    expect(PLUGIN_VERSION).toBe(manifest.version);
  });

  it("ships the fogar-tv skill without the old MCP server", () => {
    const skill = readFileSync(new URL("../skills/fogar-tv/SKILL.md", import.meta.url), "utf8");
    expect(skill).toMatch(/^---\nname: fogar-tv\n/);
    expect(skill).not.toContain("tv-canvas");
    expect(skill).toContain("personal_data");
  });

  it("the fogar-tv skill has a section for every tv tool", () => {
    const skill = readFileSync(new URL("../skills/fogar-tv/SKILL.md", import.meta.url), "utf8");
    const headings = skill.split("\n").filter((l) => l.startsWith("## "));
    const missing = FAMILIES.tv.filter((n) => !headings.some((h) => new RegExp(`\\b${n}\\b`).test(h)));
    expect(missing).toEqual([]);
  });
});
