// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { toast } from "sonner";
import { UpdateButton } from "./update-button";
import { useUpdateStore } from "@/stores/update-store";
import * as updater from "@/lib/updater";
import * as openExternal from "@/lib/open-external";
import { en } from "@/lib/i18n/locales/en";

vi.mock("@/hooks/use-translation", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) => {
      if (params?.version && key === "update_to_version") return `${key}:${params.version}`;
      return en[key] ?? key;
    },
    language: "en",
    isRtl: false,
  }),
}));

function openTriggerPopover() {
  const trigger = screen.getByRole("button", { name: /update_to_version/i });
  fireEvent.click(trigger);
}

describe("UpdateButton", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useUpdateStore.getState().reset();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.spyOn(toast, "info").mockImplementation(() => "t-info" as unknown as string & { id: string });
    vi.spyOn(toast, "error").mockImplementation(() => "t-err" as unknown as string & { id: string });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders nothing when update state is idle", () => {
    const { container } = render(<UpdateButton />);
    expect(container.firstChild).toBeNull();
  });

  it("opens Popover on standard click and triggers Microsoft Store PDP URI for MSIX installs", async () => {
    vi.spyOn(updater, "isTauriDesktop").mockReturnValue(true);
    vi.spyOn(updater, "isStoreDistributed").mockReturnValue(true);
    vi.spyOn(updater, "isMsixPackage").mockResolvedValue(true);
    const openSpy = vi.spyOn(openExternal, "openExternalUrl").mockResolvedValue(true);

    useUpdateStore.getState().markAvailable({
      currentVersion: "1.1.5",
      latestVersion: "1.2.0",
      releaseUrl: updater.MSSTORE_URL,
      source: "msstore",
    });

    render(<UpdateButton />);
    openTriggerPopover();

    const storeCta = await screen.findByRole("button", { name: /Update in Microsoft Store/i });
    fireEvent.click(storeCta);

    await waitFor(() => {
      expect(openSpy).toHaveBeenCalledWith(updater.MSSTORE_PDP_URI);
      expect(toast.info).toHaveBeenCalledWith("Opening Microsoft Store…", { id: "app-update-open" });
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Update in Microsoft Store/i })).toBeNull();
    });
  });

  it("shows Migrate to Microsoft Store (MSIX) guidance for legacy NSIS/MSI Windows installs and falls back to HTTPS URL", async () => {
    vi.spyOn(updater, "isTauriDesktop").mockReturnValue(true);
    vi.spyOn(updater, "isStoreDistributed").mockReturnValue(true);
    vi.spyOn(updater, "isMsixPackage").mockResolvedValue(false);
    const openSpy = vi
      .spyOn(openExternal, "openExternalUrl")
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    useUpdateStore.getState().markAvailable({
      currentVersion: "1.1.4",
      latestVersion: "1.2.0",
      releaseUrl: updater.MSSTORE_URL,
    });

    render(<UpdateButton />);
    await waitFor(() => {
      expect(updater.isMsixPackage).toHaveBeenCalled();
    });

    openTriggerPopover();
    const migrateCta = await screen.findByRole("button", {
      name: /Migrate to Microsoft Store \(MSIX\)/i,
    });
    fireEvent.click(migrateCta);

    await waitFor(() => {
      expect(openSpy).toHaveBeenNthCalledWith(1, updater.MSSTORE_PDP_URI);
      expect(openSpy).toHaveBeenNthCalledWith(2, updater.MSSTORE_URL);
      expect(toast.info).toHaveBeenCalled();
    });
  });

  it("surfaces inline error & toast if both Store URIs fail while keeping status available for retry", async () => {
    vi.spyOn(updater, "isTauriDesktop").mockReturnValue(true);
    vi.spyOn(updater, "isStoreDistributed").mockReturnValue(true);
    vi.spyOn(updater, "isMsixPackage").mockResolvedValue(true);
    vi.spyOn(openExternal, "openExternalUrl").mockResolvedValue(false);
    vi.stubGlobal("open", vi.fn().mockReturnValue(null));

    useUpdateStore.getState().markAvailable({
      currentVersion: "1.1.5",
      latestVersion: "1.2.0",
      releaseUrl: updater.MSSTORE_URL,
    });

    render(<UpdateButton />);
    openTriggerPopover();

    const storeCta = await screen.findByRole("button", { name: /Update in Microsoft Store/i });
    fireEvent.click(storeCta);

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        expect.stringContaining("Could not open Microsoft Store"),
        { id: "app-update-open" },
      );
      expect(useUpdateStore.getState().status).toBe("available");
      expect(screen.getByText(/Could not open Microsoft Store/i)).toBeTruthy();
      expect(screen.getByRole("button", { name: /Open Store page in browser/i })).toBeTruthy();
    });
  });

  it("runs native checkForUpdates(true) on non-Store desktop (macOS/Linux)", async () => {
    vi.spyOn(updater, "isTauriDesktop").mockReturnValue(true);
    vi.spyOn(updater, "isStoreDistributed").mockReturnValue(false);
    const checkSpy = vi
      .spyOn(updater, "checkForUpdates")
      .mockResolvedValue({ status: "downloaded", version: "1.2.0" });

    useUpdateStore.getState().markAvailable({
      currentVersion: "1.1.5",
      latestVersion: "1.2.0",
    });

    render(<UpdateButton />);
    openTriggerPopover();

    const updateBtn = await screen.findByRole("button", { name: en.update_now });
    fireEvent.click(updateBtn);

    await waitFor(() => {
      expect(checkSpy).toHaveBeenCalledWith(true, expect.objectContaining({ quiet: true }));
      expect(useUpdateStore.getState().status).toBe("ready-restart");
    });
  });

  it("closes popover and hides button on Not now dismiss", async () => {
    vi.spyOn(updater, "isTauriDesktop").mockReturnValue(true);
    vi.spyOn(updater, "isStoreDistributed").mockReturnValue(true);
    vi.spyOn(updater, "isMsixPackage").mockResolvedValue(true);

    useUpdateStore.getState().markAvailable({
      currentVersion: "1.1.5",
      latestVersion: "1.2.0",
    });

    render(<UpdateButton />);
    openTriggerPopover();

    const dismissBtn = await screen.findByRole("button", { name: en.update_not_now });
    fireEvent.click(dismissBtn);

    await waitFor(() => {
      expect(useUpdateStore.getState().status).toBe("idle");
      expect(useUpdateStore.getState().dismissedVersion).toBe("1.2.0");
    });
  });
});
