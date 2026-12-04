import AdmZip from "adm-zip";
import { describe, it, expect } from "vitest";
import {
  loadSafeMediaDataUri,
  MAX_MEDIA_COUNT,
  MAX_MEDIA_TOTAL_BYTES,
  type MediaLoaderState,
} from "./xml-utils";

describe("loadSafeMediaDataUri", () => {
  it("caps cumulative decoded media bytes, not only per-entry size", () => {
    const zip = new AdmZip();
    const payload = Buffer.alloc(3 * 1024 * 1024, 1);
    for (let i = 0; i < 12; i++) zip.addFile(`media/img${i}.png`, payload);

    const state: MediaLoaderState = { cache: new Map(), count: 0, totalBytes: 0 };
    let loaded = 0;
    for (let i = 0; i < 12; i++) {
      if (loadSafeMediaDataUri(zip, `media/img${i}.png`, state)) loaded++;
    }

    expect(loaded).toBeLessThan(12);
    expect(state.count).toBeLessThanOrEqual(MAX_MEDIA_COUNT);
    expect(state.totalBytes).toBeLessThanOrEqual(MAX_MEDIA_TOTAL_BYTES);
    expect(state.cache.size).toBe(state.count);
  });
});
