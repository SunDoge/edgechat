import { expect, it } from "vitest";
import { browserDeviceName } from "./browser-device-name";

it("distinguishes browsers that include a Chrome or Safari token", () => {
  expect(browserDeviceName("Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36 Edg/130.0", 0)).toBe("Windows · Edge");
  expect(browserDeviceName("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) FxiOS/130.0 Mobile Safari/605.1.15", 5)).toBe("iOS · Firefox");
});

it("recognizes iPad Safari when it requests the desktop site", () => {
  const ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Version/18.0 Safari/605.1.15";
  expect(browserDeviceName(ua, 5)).toBe("iPadOS · Safari");
  expect(browserDeviceName(ua, 0)).toBe("macOS · Safari");
});
