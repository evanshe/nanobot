import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FileEditGroup, type FileEditSummary } from "@/components/thread/activity/FileEditRow";

vi.mock("@/components/thread/activity/DiffSyntaxHighlight", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/thread/activity/DiffSyntaxHighlight")>();
  return { ...actual, DiffSyntaxHighlight: actual.PlainDiffLines };
});
afterEach(cleanup);

it("keeps an opened diff across an equivalent history payload and resets for changed contents", async () => {
  const edit: FileEditSummary = { key: "controlled", path: "controlled.txt", added: 1, deleted: 1, approximate: false, binary: false, status: "done", pending: false, diff: { format: "unified", text: "--- controlled.txt\n+++ controlled.txt\n@@ -1 +1 @@\n+new\n-old" } };
  const { rerender } = render(<FileEditGroup edits={[edit]} displayMode="collapsed_diff" />);
  fireEvent.click(screen.getByTestId("file-edit-diff-toggle"));
  expect(await screen.findByTestId("file-edit-diff")).toBeInTheDocument();
  rerender(<FileEditGroup edits={[{ ...edit, diff: { ...edit.diff! } }]} displayMode="collapsed_diff" />);
  expect(screen.getByTestId("file-edit-diff-toggle")).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByTestId("file-edit-diff")).toBeInTheDocument();
  rerender(<FileEditGroup edits={[{ ...edit, diff: { ...edit.diff!, text: "--- controlled.txt\n+++ controlled.txt\n@@ -1 +1 @@\n+another\n-old" } }]} displayMode="collapsed_diff" />);
  await waitFor(() => expect(screen.getByTestId("file-edit-diff-toggle")).toHaveAttribute("aria-expanded", "false"));
});
