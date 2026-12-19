import { afterEach, describe, expect, test } from "bun:test"
import { TextRenderable } from "@opentui/core"
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing"

import { RuntimeControls } from "./runtime-controls"

const originalFetch = globalThis.fetch
const theme = { text: "#FFFFFF", muted: "#999999", border: "#555555", accent: "#EF8E30", faint: "#666666" } satisfies ConstructorParameters<typeof RuntimeControls>[1]
async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000
  while (!check() && Date.now() < deadline) await Bun.sleep(5)
  expect(check()).toBe(true)
}

describe("runtime model picker freshness", () => {
  let setup: TestRendererSetup | undefined
  afterEach(() => {
    if (setup && !setup.renderer.isDestroyed) setup.renderer.destroy()
    setup = undefined
    globalThis.fetch = originalFetch
  })

  async function mount() {
    setup = await createTestRenderer({ width: 80, height: 20, screenMode: "alternate-screen" })
    const picked: string[] = [], errors: string[] = []
    const controls = new RuntimeControls(setup.renderer, theme, {
      apiUrl: "http://127.0.0.1:18999", apiToken: "synthetic", model: "old-model", modelPreset: "Old", workspace: "/synthetic", access: "workspace access",
      available: () => true, beforeOpen() {}, refreshScope: async () => {}, onModel: name => { picked.push(name) }, onAccess() {}, onStatus: message => { errors.push(message) }, onVisibilityChange() {},
    })
    setup.renderer.root.add(controls.modelText)
    setup.renderer.root.add(controls.menuRoot)
    const renderer = setup
    async function open() { await renderer.renderOnce(); await renderer.mockMouse.click(controls.modelText.x + 2, controls.modelText.y); await until(() => controls.visible); await renderer.renderOnce() }
    async function choose(name: string) {
      const row = controls.menuRoot.getChildren().find(node => node instanceof TextRenderable && node.plainText.includes(name))
      if (!row) throw new Error("model choice was not rendered: " + name)
      await renderer.mockMouse.click(row.x + 2, row.y)
    }
    return { controls, picked, errors, renderer, open, choose }
  }

  test("reloads cached choices immediately after model/preset identity changes", async () => {
    let catalog = [{ name: "Old", model: "old-model" }, { name: "Backup", model: "backup-model" }], requests = 0
    globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input)
      if (url.endsWith("/api/settings")) { requests += 1; return Response.json({ model_presets: catalog }) }
      if (url.endsWith("/api/workspaces")) return Response.json({ controls: { can_use_full_access: false } })
      throw new Error("unexpected fixture request: " + url)
    }, { preconnect: originalFetch.preconnect })
    const ui = await mount()
    await ui.open()
    expect(ui.renderer.captureCharFrame()).toContain("old-model")
    ui.controls.hide()
    catalog = [{ name: "Renamed", model: "new-model" }, { name: "Backup", model: "backup-model" }]
    ui.controls.updateModel("new-model", "Renamed")
    await ui.open()
    expect(ui.renderer.captureCharFrame()).toContain("new-model")
    expect(ui.renderer.captureCharFrame()).not.toContain("old-model")
    await ui.choose("Backup")
    ui.controls.updateModel("backup-model", "Backup")
    await ui.open()
    await ui.choose("Renamed")
    expect(ui.picked).toEqual(["Backup", "Renamed"])
    ui.controls.updateModel("new-model", "Renamed")
    await ui.open()
    ui.controls.hide()
    catalog = [{ name: "Renamed", model: "edited-model" }]
    ui.controls.updateModel("edited-model", "Renamed")
    await ui.open()
    expect(ui.renderer.captureCharFrame()).toContain("edited-model")
    expect(ui.renderer.captureCharFrame()).not.toContain("new-model")
    expect(requests).toBe(5)
    expect(ui.errors).toEqual([])
  })

  test("discards an in-flight catalog from before a model update and opens current choices", async () => {
    let requests = 0, release!: (response: Response) => void
    const oldResponse = new Promise<Response>(resolve => { release = resolve })
    globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input)
      if (url.endsWith("/api/settings")) { requests += 1; return requests === 1 ? oldResponse : Response.json({ model_presets: [{ name: "Renamed", model: "new-model" }] }) }
      if (url.endsWith("/api/workspaces")) return Response.json({ controls: { can_use_full_access: false } })
      throw new Error("unexpected fixture request: " + url)
    }, { preconnect: originalFetch.preconnect })
    const ui = await mount()
    ui.controls.preload()
    await until(() => requests === 1)
    ui.controls.updateModel("new-model", "Renamed")
    const opened = ui.open()
    release(Response.json({ model_presets: [{ name: "Old", model: "old-model" }] }))
    await opened
    expect(ui.renderer.captureCharFrame()).toContain("new-model")
    expect(ui.renderer.captureCharFrame()).not.toContain("old-model")
    expect(requests).toBe(2)
    expect(ui.errors).toEqual([])
  })
})
