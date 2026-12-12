// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { toast } from "sonner";
import { UpdateButton } from "./update-button";
import { useUpdateStore } from "@/stores/update-store";
import * as updater from "@/lib/updater";
import * as openExternal from "@/lib/open-external";
import { en } from "@/lib/i18n/locales/en";

const tauriEventMocks = vi.hoisted(() => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauriEventMocks.listen }));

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
    tauriEventMocks.listen.mockReset();
    tauriEventMocks.listen.mockResolvedValue(vi.fn());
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

  it("starts the Microsoft Store package update for MSIX installs", async () => {
    vi.spyOn(updater, "isTauriDesktop").mockReturnValue(true);
    vi.spyOn(updater, "isStoreDistributed").mockReturnValue(true);
    vi.spyOn(updater, "isMsixPackage").mockResolvedValue(true);
    const startSpy = vi
      .spyOn(updater, "startMicrosoftStoreUpdate")
      .mockResolvedValue({ status: "started" });
    const openSpy = vi.spyOn(openExternal, "openExternalUrl");

    useUpdateStore.getState().markAvailable({
      currentVersion: "1.1.5",
      latestVersion: "1.2.0",
      releaseUrl: updater.MSSTORE_URL,
      source: "msstore",
    });

    render(<UpdateButton />);
    openTriggerPopover();

    const storeCta = await screen.findByRole("button", { name: /Update in Microsoft Store/i });
    expect(screen.queryByRole("button", { name: /Migrate to Microsoft Store/i })).toBeNull();
    fireEvent.click(storeCta);

    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(openSpy).not.toHaveBeenCalled();
      expect(toast.info).toHaveBeenCalledWith("Starting Microsoft Store update…", {
        id: "app-update-open",
        duration: 12000,
      });
      expect(useUpdateStore.getState().status).toBe("installing");
    });
  });

  it("offers a retry when the background Microsoft Store operation fails", async () => {
    vi.spyOn(updater, "isTauriDesktop").mockReturnValue(true);
    vi.spyOn(updater, "isStoreDistributed").mockReturnValue(true);
    vi.spyOn(updater, "isMsixPackage").mockResolvedValue(true);
    const startSpy = vi
      .spyOn(updater, "startMicrosoftStoreUpdate")
      .mockResolvedValue({ status: "started" });
    type FailureHandler = (event: { payload: string }) => void;
    let failureHandler: FailureHandler | undefined;
    tauriEventMocks.listen.mockImplementation(async (name: string, handler: FailureHandler) => {
      if (name === updater.MSSTORE_UPDATE_FAILED_EVENT) failureHandler = handler;
      return vi.fn();
    });

    useUpdateStore.getState().markAvailable({
      currentVersion: "1.1.5",
      latestVersion: "1.2.0",
      releaseUrl: updater.MSSTORE_URL,
      source: "msstore",
    });

    render(<UpdateButton />);
    openTriggerPopover();
    fireEvent.click(await screen.findByRole("button", { name: /Update in Microsoft Store/i }));
    await waitFor(() => {
      expect(useUpdateStore.getState().status).toBe("installing");
      expect(failureHandler).toBeDefined();
    });
    expect(tauriEventMocks.listen).toHaveBeenCalledWith(
      updater.MSSTORE_UPDATE_FAILED_EVENT,
      expect.any(Function),
    );

    await act(async () => {
      failureHandler!({ payload: "Store download failed" });
    });
    await waitFor(() => {
      expect(useUpdateStore.getState().status).toBe("failed");
      expect(useUpdateStore.getState().error).toBe("Store download failed");
    });

    fireEvent.click(screen.getByRole("button", { name: "Store download failed" }));
    fireEvent.click(await screen.findByRole("button", { name: en.update_retry_update }));
    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledTimes(2);
      expect(useUpdateStore.getState().status).toBe("installing");
    });
  });

  it("flips to the restart action when the Store finishes staging the update", async () => {
    vi.spyOn(updater, "isTauriDesktop").mockReturnValue(true);
    vi.spyOn(updater, "isStoreDistributed").mockReturnValue(true);
    vi.spyOn(updater, "isMsixPackage").mockResolvedValue(true);
    type ReadyHandler = () => void;
    let readyHandler: ReadyHandler | undefined;
    tauriEventMocks.listen.mockImplementation(async (name: string, handler: ReadyHandler) => {
      if (name === updater.MSSTORE_UPDATE_READY_EVENT) readyHandler = handler;
      return vi.fn();
    });

    useUpdateStore.getState().markAvailable({
      currentVersion: "1.1.5",
      latestVersion: "1.2.0",
      releaseUrl: updater.MSSTORE_URL,
      source: "msstore",
    });
    useUpdateStore.getState().markInstalling();

    render(<UpdateButton />);
    await waitFor(() => expect(readyHandler).toBeDefined());
    await act(async () => {
      readyHandler!();
    });

    await waitFor(() => expect(useUpdateStore.getState().status).toBe("ready-restart"));
    fireEvent.click(screen.getByRole("button", { name: en.update_ready_restart }));
    expect(await screen.findByRole("button", { name: en.update_restart_now })).toBeTruthy();
  });

  it("never offers migration while package identity is unknown", async () => {
    vi.spyOn(updater, "isTauriDesktop").mockReturnValue(true);
    vi.spyOn(updater, "isStoreDistributed").mockReturnValue(true);
    vi.spyOn(updater, "isMsixPackage").mockResolvedValue(null);

    useUpdateStore.getState().markAvailable({
      currentVersion: "1.1.5",
      latestVersion: "1.2.0",
      releaseUrl: updater.MSSTORE_URL,
    });

    render(<UpdateButton />);
    await waitFor(() => {
      expect(updater.isMsixPackage).toHaveBeenCalled();
    });
    openTriggerPopover();

    await screen.findByRole("button", { name: /Update in Microsoft Store/i });
    expect(screen.queryByRole("button", { name: /Migrate to Microsoft Store/i })).toBeNull();
  });

  it("shows Migrate to Microsoft Store (MSIX) guidance for legacy NSIS/MSI Windows installs and falls back to HTTPS URL", async () => {
    vi.spyOn(updater, "isTauriDesktop").mockReturnValue(true);
    vi.spyOn(updater, "isStoreDistributed").mockReturnValue(true);
    vi.spyOn(updater, "isMsixPackage").mockResolvedValue(false);
    vi.spyOn(updater, "startMicrosoftStoreUpdate").mockResolvedValue({
      status: "not-packaged",
    });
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
    vi.spyOn(updater, "startMicrosoftStoreUpdate").mockResolvedValue({
      status: "unavailable",
    });
    const openSpy = vi.spyOn(openExternal, "openExternalUrl").mockResolvedValue(false);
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
      expect(openSpy).toHaveBeenNthCalledWith(1, updater.MSSTORE_UPDATES_URI);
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
