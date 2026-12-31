import { expect, it } from "vitest";
import { chatToken, pastedChatToken } from "./chat-link";

const origin = "https://chat.example";

it("keeps leading zeroes and accepts grouped and full-width numeric codes", () => {
  for (const code of ["00123456", "0012 3456", "００１２－３４５６", "0012-3456"]) {
    expect(pastedChatToken(code, origin)).toBe("00123456");
  }
  expect(chatToken("#join=00123456")).toBe("00123456");
  for (const value of ["1234567", "123456789", "ABCD1234", "id: 12345678"]) {
    expect(pastedChatToken(value, origin)).toBeNull();
  }
});

it("accepts only same-origin chat links and preserves token case", () => {
  const token = "aB_".repeat(14) + "Z";
  expect(pastedChatToken(origin + "/#join=" + token, origin)).toBe(token);
  expect(pastedChatToken("https://other.example/#join=" + token, origin)).toBeNull();
});
