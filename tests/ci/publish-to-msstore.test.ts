import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import {
  validateConfig,
  resolveMsixPath,
  replacePackages,
  applyReleaseNotes,
  collectScreenshots,
  applyScreenshots,
  buildZipBundle,
} from "../../scripts/publish-to-msstore.mjs";
import {
  formatStoreReleaseNotes,
  getStoreReleaseNotes,
} from "../../scripts/release-notes.mjs";

describe("Microsoft Store submission helper (publish-to-msstore.mjs)", () => {
  describe("validateConfig", () => {
    it("skips gracefully when RELEASE_TAG is not set", () => {
      const res = validateConfig({} as any);
      expect(res.valid).toBe(false);
      expect(res.skip).toBe(true);
      expect(res.reason).toContain("RELEASE_TAG is not set");
    });

    it("skips gracefully on non-semver tags (e.g. branch or custom build tags)", () => {
      const res = validateConfig({ RELEASE_TAG: "beta-build-1" } as any);
      expect(res.valid).toBe(false);
      expect(res.skip).toBe(true);
      expect(res.reason).toContain("not a semver tag");
    });

    it("skips gracefully when any required MSSTORE credentials are missing", () => {
      const incomplete = {
        RELEASE_TAG: "v1.2.0",
        MSSTORE_TENANT_ID: "test-tenant",
        // missing CLIENT_ID, CLIENT_SECRET, PRODUCT_ID
      } as any;
      const res = validateConfig(incomplete);
      expect(res.valid).toBe(false);
      expect(res.skip).toBe(true);
      expect(res.reason).toContain("Missing MSSTORE_* credentials");
      expect(res.reason).toContain("MSSTORE_CLIENT_ID");
      expect(res.reason).not.toContain("MSSTORE_TENANT_ID");
    });

    it("treats unexpanded Azure DevOps $(VAR) placeholders as missing credentials", () => {
      const res = validateConfig({
        RELEASE_TAG: "v1.2.0",
        MSSTORE_TENANT_ID: "$(MSSTORE_TENANT_ID)",
        MSSTORE_CLIENT_ID: "$(MSSTORE_CLIENT_ID)",
        MSSTORE_CLIENT_SECRET: "secret-789",
        MSSTORE_PRODUCT_ID: "9NJXKNSS00WQ",
      } as any);
      expect(res.valid).toBe(false);
      expect(res.skip).toBe(true);
      expect(res.reason).toContain("Missing MSSTORE_* credentials");
      expect(res.reason).toContain("MSSTORE_TENANT_ID");
      expect(res.reason).toContain("MSSTORE_CLIENT_ID");
    });

    it("validates successfully when all required parameters are provided", () => {
      const full = {
        RELEASE_TAG: "v1.2.0",
        MSSTORE_TENANT_ID: "tenant-123",
        MSSTORE_CLIENT_ID: "client-456",
        MSSTORE_CLIENT_SECRET: "secret-789",
        MSSTORE_PRODUCT_ID: "9NXXXXXXXXXX",
      } as any;
      const res = validateConfig(full);
      expect(res.valid).toBe(true);
      expect(res.skip).toBe(false);
      expect(res.config).toBeTruthy();
      const cfg = res.config!;
      expect(cfg.tag).toBe("v1.2.0");
      expect(cfg.productId).toBe("9NXXXXXXXXXX");
      expect(cfg.tenantId).toBe("tenant-123");
    });
  });

  describe("resolveMsixPath", () => {
    it("targets the pack-msix output for the given version", () => {
      expect(resolveMsixPath("1.2.0").endsWith("HermOS.IDE_1.2.0_x64.msix")).toBe(true);
    });

    it("strips a v prefix", () => {
      expect(resolveMsixPath("v1.2.0").endsWith("HermOS.IDE_1.2.0_x64.msix")).toBe(true);
    });
  });

  describe("replacePackages", () => {
    it("retires existing .msix packages and appends the new one as PendingUpload", () => {
      const submission = {
        applicationPackages: [
          { fileName: "HermOS.IDE_1.1.4_x64.msix", fileStatus: "Processed", id: "1" },
          { fileName: "icon.png", fileStatus: "Uploaded", id: "2" },
        ],
      };
      const packages = replacePackages(submission, "HermOS.IDE_1.2.0_x64.msix");
      expect(packages.find((p) => p.fileName === "HermOS.IDE_1.1.4_x64.msix")?.fileStatus).toBe(
        "PendingDelete",
      );
      expect(packages.find((p) => p.fileName === "icon.png")?.fileStatus).toBe("Uploaded");
      expect(packages.filter((p) => p.fileName === "HermOS.IDE_1.2.0_x64.msix")).toEqual([
        { fileName: "HermOS.IDE_1.2.0_x64.msix", fileStatus: "PendingUpload" },
      ]);
    });

    it("tolerates PascalCase submission payloads", () => {
      const submission = { ApplicationPackages: [{ FileName: "old.msix", FileStatus: "Uploaded" }] };
      const packages = replacePackages(submission, "new.msix");
      const oldPkg = packages.find((p) => (p.fileName ?? p.FileName) === "old.msix");
      expect(oldPkg?.fileStatus).toBe("PendingDelete");
      expect(packages.find((p) => p.fileName === "new.msix")?.fileStatus).toBe("PendingUpload");
    });

    it("throws when the submission has no package list", () => {
      expect(() => replacePackages({}, "new.msix")).toThrow("applicationPackages");
    });
  });

  describe("buildZipBundle", () => {
    it("zips the msix and any staged screenshots into their archive paths", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hermos-msstore-"));
      try {
        const msixPath = path.join(dir, "HermOS.IDE_1.2.0_x64.msix");
        const shotPath = path.join(dir, "01-app.png");
        fs.writeFileSync(msixPath, "fake-msix-bytes");
        fs.writeFileSync(shotPath, "fake-png-bytes");
        const bundlePath = path.join(dir, "bundle.zip");
        buildZipBundle(msixPath, bundlePath, [
          { fileName: "screenshots/01-app.png", fullPath: shotPath },
        ]);
        const zip = new AdmZip(bundlePath);
        expect(zip.getEntries().map((e) => e.entryName)).toEqual([
          "HermOS.IDE_1.2.0_x64.msix",
          "screenshots/01-app.png",
        ]);
        expect(zip.readAsText("HermOS.IDE_1.2.0_x64.msix")).toBe("fake-msix-bytes");
        expect(zip.readAsText("screenshots/01-app.png")).toBe("fake-png-bytes");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("collectScreenshots & applyScreenshots", () => {
    it("discovers the repository Microsoft Store screenshots as valid PNGs >= 1366x768", () => {
      const shots = collectScreenshots();
      expect(shots.length).toBeGreaterThanOrEqual(2);
      for (const shot of shots) {
        expect(shot.fileName).toMatch(/^screenshots\/.*\.png$/);
        const buf = fs.readFileSync(shot.fullPath);
        // PNG signature + IHDR dimensions
        expect(buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true);
        const width = buf.readUInt32BE(16);
        const height = buf.readUInt32BE(20);
        expect(width).toBeGreaterThanOrEqual(1366);
        expect(height).toBeGreaterThanOrEqual(768);
      }
    });

    it("stages new screenshots as PendingUpload while preserving existing images and the 10-slot Store cap", () => {
      const submission = {
        listings: {
          "en-us": {
            baseListing: {
              images: [
                { fileName: "logo.png", fileStatus: "Uploaded", imageType: "StoreLogoSquare" },
                { fileName: "screenshots/existing.png", fileStatus: "Uploaded", imageType: "Screenshot" },
              ],
            },
          },
          "fr-fr": {
            baseListing: {
              images: [{ fileName: "fr.png", fileStatus: "Uploaded", imageType: "Screenshot" }],
            },
          },
        },
      };
      const shots = [
        { fileName: "screenshots/existing.png", fullPath: "/tmp/existing.png", description: "Existing" },
        { fileName: "screenshots/01-workspace.png", fullPath: "/tmp/01.png", description: "Workspace" },
        { fileName: "screenshots/02-review.png", fullPath: "/tmp/02.png", description: "Review" },
      ];

      const toUpload = applyScreenshots(submission, shots);
      expect(toUpload.map((s) => s.fileName)).toEqual([
        "screenshots/01-workspace.png",
        "screenshots/02-review.png",
      ]);
      expect(submission.listings["en-us"].baseListing.images).toHaveLength(4);
      expect(submission.listings["en-us"].baseListing.images[2]).toEqual({
        fileName: "screenshots/01-workspace.png",
        fileStatus: "PendingUpload",
        imageType: "Screenshot",
        description: "Workspace",
      });
      // Non-English listings are left untouched.
      expect(submission.listings["fr-fr"].baseListing.images).toHaveLength(1);
    });

    it("stops before exceeding Microsoft Store's 10-screenshot cap", () => {
      const existing = Array.from({ length: 9 }, (_, i) => ({
        fileName: `old-${i}.png`,
        fileStatus: "Uploaded",
        imageType: "Screenshot",
      }));
      const submission = { listings: { "en-us": { baseListing: { images: existing } } } };
      const toUpload = applyScreenshots(submission, [
        { fileName: "screenshots/a.png", fullPath: "/tmp/a.png", description: "A" },
        { fileName: "screenshots/b.png", fullPath: "/tmp/b.png", description: "B" },
      ]);
      expect(toUpload.map((s) => s.fileName)).toEqual(["screenshots/a.png"]);
      expect(submission.listings["en-us"].baseListing.images).toHaveLength(10);
    });
  });

  describe("formatStoreReleaseNotes & getStoreReleaseNotes", () => {
    it("extracts plain-text highlights for v1.1.6, strips markdown/links, and omits GitHub downloads footer", () => {
      const notes = getStoreReleaseNotes("v1.1.6");
      expect(notes.length).toBeGreaterThan(50);
      expect(notes.length).toBeLessThanOrEqual(1500);
      expect(notes).toContain("Plugins, Skills & MCP Upgrades:");
      expect(notes).toContain("Native Office OOXML & Offline Skill:");
      expect(notes).toContain("UI & Microsoft Store Pipeline:");
      expect(notes).not.toContain("**");
      expect(notes).not.toContain("####");
      expect(notes).not.toContain("Downloads & Verification");
      expect(notes).not.toContain("https://apps.microsoft.com");
    });

    it("caps notes cleanly at Partner Center's 1,500-character limit", () => {
      const longBody = [
        "#### Highlights",
        ...Array.from({ length: 40 }, (_, i) => `- **Feature ${i}**: ${"x".repeat(60)}`),
        "",
        "#### Downloads & Verification",
        "Ignored footer",
      ].join("\n");
      const formatted = formatStoreReleaseNotes(longBody, 1500);
      expect(formatted.length).toBeLessThanOrEqual(1500);
      expect(formatted).toContain("Feature 0:");
      expect(formatted).not.toContain("Ignored footer");
    });
  });

  describe("applyReleaseNotes", () => {
    it("writes releaseNotes into English listing(s) while preserving other localized listings", () => {
      const submission = {
        listings: {
          "en-us": { baseListing: { title: "HermOS IDE", releaseNotes: "old" } },
          "fr-fr": { baseListing: { title: "HermOS IDE", releaseNotes: "notes existantes" } },
        },
      };
      const changed = applyReleaseNotes(submission, "New features and fixes");
      expect(changed).toBe(true);
      expect(submission.listings["en-us"].baseListing.releaseNotes).toBe("New features and fixes");
      expect(submission.listings["fr-fr"].baseListing.releaseNotes).toBe("notes existantes");
    });

    it("tolerates PascalCase payloads and preserves field casing", () => {
      const submission = {
        Listings: {
          "en-US": { BaseListing: { ReleaseNotes: "old" } },
        },
      };
      const changed = applyReleaseNotes(submission, "v1.1.6 updates");
      expect(changed).toBe(true);
      expect(submission.Listings["en-US"].BaseListing.ReleaseNotes).toBe("v1.1.6 updates");
    });

    it("skips on initial submission or empty notes", () => {
      const submission = {
        listings: { "en-us": { baseListing: { releaseNotes: "" } } },
      };
      expect(applyReleaseNotes(submission, "v1.0.0 notes", { isFirstSubmission: true })).toBe(false);
      expect(submission.listings["en-us"].baseListing.releaseNotes).toBe("");
      expect(applyReleaseNotes(submission, "   ")).toBe(false);
    });
  });
});
