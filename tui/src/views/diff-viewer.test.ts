import { describe, expect, test } from "bun:test"

import { latestTurnFileEdits, mergeFileEdits } from "./diff-viewer"

describe("DiffViewer projection", () => {
  test("merges lifecycle frames without losing the final unified patch", () => {
    const edits = mergeFileEdits(
      [{ call_id: "edit-1", tool: "edit_file", path: "src/app.ts", status: "editing" }],
      [{
        call_id: "edit-1",
        tool: "edit_file",
        path: "src/app.ts",
        status: "done",
        added: 2,
        deleted: 1,
        diff: { format: "unified", text: "--- a/src/app.ts\n+++ b/src/app.ts" },
      }],
    )

    expect(edits).toHaveLength(1)
    expect(edits[0]?.status).toBe("done")
    expect(edits[0]?.diff?.text).toContain("+++ b/src/app.ts")
  })

  test("replayed start frames do not overwrite a newer completed edit", () => {
    const started = { call_id: "edit-1", tool: "write_file", path: "controlled.txt", phase: "start", status: "editing", added: 0, deleted: 0, approximate: true }
    const completed = { ...started, phase: "end", status: "done", added: 1, deleted: 1, approximate: false, diff: { format: "unified", text: "--- controlled.txt\n+++ controlled.txt\n@@ -1 +1 @@\n+new\n-old" } }
    expect(latestTurnFileEdits([
      { role: "user", content: "edit controlled.txt" },
      { role: "activity", content: "", fileEdits: [started] },
      { role: "activity", content: "", fileEdits: [completed] },
      { role: "assistant", content: "done" },
    ])).toEqual([completed])
  })

  test("uses only the newest user turn instead of leaking an older diff", () => {
    const oldEdit = {
      call_id: "old",
      tool: "edit_file",
      path: "old.ts",
      status: "done",
      diff: { format: "unified", text: "old" },
    }
    expect(latestTurnFileEdits([
      { role: "user", content: "edit the old file" },
      { role: "activity", content: "", fileEdits: [oldEdit] },
      { role: "assistant", content: "done" },
      { role: "user", content: "just explain it" },
      { role: "assistant", content: "explained" },
    ])).toEqual([])

    expect(latestTurnFileEdits([
      { role: "user", content: "edit the old file" },
      { role: "activity", content: "", fileEdits: [oldEdit] },
      { role: "assistant", content: "done" },
    ])).toEqual([oldEdit])
  })
})
