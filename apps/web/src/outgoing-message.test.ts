import { afterEach, expect, it, vi } from "vitest";
import { prepareOutgoingMessage } from "./outgoing-message";

const limit = "字".repeat(16_000);
const draft = "  " + limit + "\n尾  ";
const files = [new File(["a"], "a.txt")];
afterEach(() => vi.unstubAllGlobals());

it("keeps text at the limit inline", () => {
  expect(prepareOutgoingMessage(limit, files, false)).toEqual({ content: limit, files });
});

it("allows cancellation and preserves the original draft and attachments on retry", async () => {
  const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  vi.stubGlobal("window", { confirm });
  expect(prepareOutgoingMessage(draft, files, false)).toBeNull();
  const result = prepareOutgoingMessage(draft, files, false);
  expect(result?.content).toBe("");
  expect(result?.files?.[0]).toBe(files[0]);
  expect(await result?.files?.[1].text()).toBe(draft);
  expect(files).toHaveLength(1);
});

it("explains when attachments cannot be added", () => {
  expect(prepareOutgoingMessage(draft, [], true)?.error).toContain("接受");
  expect(prepareOutgoingMessage(draft, Array(10).fill(files[0]), false)?.error).toContain("移除");
});
