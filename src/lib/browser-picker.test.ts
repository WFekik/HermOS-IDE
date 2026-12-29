import { describe, it, expect } from "vitest";
import {
  buildAckPickerScript,
  buildPollPickerScript,
  buildStartPickerScript,
  buildStopPickerScript,
  formatElementCommentForAgent,
  sanitizePickerPollPayload,
} from "./browser-picker";

describe("browser-picker", () => {
  it("sanitizes untrusted poll payloads, strips unsafe URLs, and clamps strings", () => {
    const res = sanitizePickerPollPayload({
      active: true,
      hasSelection: true,
      cancelled: false,
      submitted: {
        id: "el_123",
        mode: "draft",
        element: {
          selector: "#hero-cta",
          tag: "BUTTON<script>",
          id: "hero-cta",
          classes: ["btn", "primary", "a", "b", "c", "d", "e", "f", "extra"],
          role: "button",
          textSnippet: "  Get\x00 started  ",
          outerHtmlSnippet: '<button id="hero-cta">Get started</button>',
          rect: { x: 12.4, y: 34.8, width: 120.2, height: -5 },
          url: "javascript:alert(1)",
          title: "Landing Page",
        },
        comment: "Make this button higher contrast",
        createdAt: 1700000000000,
      },
    });

    expect(res.active).toBe(true);
    expect(res.submitted).not.toBeNull();
    expect(res.submitted?.mode).toBe("draft");
    expect(res.submitted?.element.tag).toBe("buttonscript");
    expect(res.submitted?.element.classes).toHaveLength(8);
    expect(res.submitted?.element.url).toBe("");
    expect(res.submitted?.element.rect).toEqual({ x: 12, y: 35, width: 120, height: 0 });
    expect(res.submitted?.element.textSnippet).toBe("Get started");
  });

  it("drops malformed submissions missing selector or comment", () => {
    const res = sanitizePickerPollPayload({
      active: false,
      submitted: { id: "el_1", element: { selector: "", tag: "div" }, comment: "hi" },
    });
    expect(res.submitted).toBeNull();
  });

  it("formats element comments clearly for the agent prompt", () => {
    const msg = formatElementCommentForAgent({
      id: "el_1",
      mode: "send",
      element: {
        selector: "header > nav > a.signup",
        tag: "a",
        role: "link",
        textSnippet: "Sign up",
        outerHtmlSnippet: '<a class="signup">Sign up</a>',
        rect: { x: 900, y: 12, width: 88, height: 34 },
        url: "http://localhost:3000/pricing",
        title: "Pricing",
      },
      comment: "Align this link vertically with the logo.",
      createdAt: 1700000000000,
    });

    expect(msg).toContain("**Browser element comment**");
    expect(msg).toContain("Pricing (`http://localhost:3000/pricing`)");
    expect(msg).toContain("`header > nav > a.signup`");
    expect(msg).toContain("`<a>` (88×34px at 900,12)");
    expect(msg).toContain("Align this link vertically with the logo.");
    expect(msg).toContain("```html");
  });

  it("builds self-contained scripts, strips input values, and strips unsafe chars from ack id", () => {
    const start = buildStartPickerScript();
    expect(start).toContain("__hermosPickerState");
    expect(start).toContain("Add to Chat");
    expect(start).toContain("removeAttribute('value')");
    expect(buildPollPickerScript()).toContain("__hermosPickerState");
    expect(buildStopPickerScript()).toContain("__hermosPickerStop");
    const ack = buildAckPickerScript("el_1' + alert(1) + '");
    expect(ack).not.toContain("alert(1)");
    expect(ack).toContain("el_1alert1");
  });

  it("widens markdown code fence when outerHtmlSnippet contains triple backticks", () => {
    const msg = formatElementCommentForAgent({
      id: "el_2",
      mode: "send",
      element: {
        selector: "div.code",
        tag: "div",
        outerHtmlSnippet: '<div data-doc="```">x</div>',
        rect: { x: 0, y: 0, width: 100, height: 20 },
        url: "http://localhost:3000",
        title: "Docs",
      },
      comment: "Check escaping",
      createdAt: 1700000000000,
    });
    expect(msg).toContain("````html");
  });
});
