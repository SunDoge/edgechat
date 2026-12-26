import { expect, it } from "vitest";
import { splitText } from "./TextPreview";

it("preserves the full text and keeps surrogate pairs together across pages", () => {
  const text = "文".repeat(31_999) + "😀" + "a".repeat(80_000);
  const pages = splitText(text);
  expect(pages.join("")).toBe(text);
  expect(pages[1].startsWith("😀")).toBe(true);
  expect(pages.every((page) => page.length <= 32_000)).toBe(true);
});

it("prefers a nearby newline without losing blank lines or indentation", () => {
  const line = "a".repeat(25_000) + "\r\n";
  const rest = "\n  " + "b".repeat(10_000);
  const pages = splitText(line + rest);
  expect(pages[0]).toBe(line + "\n");
  expect(pages.join("")).toBe(line + rest);
});
