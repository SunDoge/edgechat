import { expect, it } from "vitest";
import { contactAddress, contactLink, parseContactHash } from "./contact-link";

const origin = "https://chat.example";
const address = "@alice:chat.example";

it("resolves short names and preserves previous server addresses for server-side alias resolution", () => {
  for (const input of [" Alice ", "@Alice", address, contactLink(origin, address)]) {
    expect(contactAddress(input, "chat.example", origin)).toBe(address);
  }
  expect(contactAddress("@alice:old.example", "chat.example", origin)).toBe("@alice:old.example");
});

it("keeps contact links distinct from invitation, notification and external links", () => {
  expect(parseContactHash(new URL(contactLink(origin, address)).hash)).toBe(address);
  expect(parseContactHash("#invite=invalid")).toBeNull();
  expect(parseContactHash("#message?room=hello&seq=1")).toBeNull();
  expect(contactAddress(contactLink("https://other.example", address), "chat.example", origin)).toBeNull();
  expect(contactAddress("https://", "chat.example", origin)).toBeNull();
});
