import { describe, it, expect } from "vitest";
import { isBrowserChromePageUrl, isBrowserInternalPageUrl } from "./browser-targets";

describe("browser target URL classification", () => {
  it("flags the browser's own new-tab pages", () => {
    expect(isBrowserChromePageUrl("edge://newtab/")).toBe(true);
    expect(isBrowserChromePageUrl("edge://newtab")).toBe(true);
    expect(isBrowserChromePageUrl("chrome://newtab/")).toBe(true);
    expect(isBrowserChromePageUrl("chrome://new-tab-page/")).toBe(true);
    expect(isBrowserChromePageUrl("edge://welcome/")).toBe(true);
    expect(
      isBrowserChromePageUrl("https://ntp.msn.com/edge/ntp?locale=fr&title=Nouvel%20onglet"),
    ).toBe(true);
    expect(isBrowserChromePageUrl("https://NTP.MSN.COM/edge/ntp")).toBe(true);
    expect(isBrowserChromePageUrl("https://sub.ntp.msn.com/edge/ntp")).toBe(true);
  });

  it("keeps user pages out of the browser-chrome classification", () => {
    expect(isBrowserChromePageUrl("http://localhost:5173/")).toBe(false);
    expect(isBrowserChromePageUrl("https://example.com/")).toBe(false);
    expect(isBrowserChromePageUrl("https://www.msn.com/")).toBe(false);
    expect(isBrowserChromePageUrl("https://notntp.msn.com/")).toBe(false);
    expect(isBrowserChromePageUrl("")).toBe(false);
    expect(isBrowserChromePageUrl(undefined)).toBe(false);
    expect(isBrowserChromePageUrl(null)).toBe(false);
  });

  it("treats the blank document as an internal page", () => {
    expect(isBrowserInternalPageUrl("about:blank")).toBe(true);
    expect(isBrowserInternalPageUrl("chrome-error://chromewebdata/")).toBe(true);
    expect(isBrowserInternalPageUrl("ABOUT:BLANK")).toBe(true);
    expect(isBrowserInternalPageUrl("edge://newtab/")).toBe(true);
    expect(isBrowserInternalPageUrl("http://localhost:5173/")).toBe(false);
    expect(isBrowserInternalPageUrl(undefined)).toBe(false);
  });
});
