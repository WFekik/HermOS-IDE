export type ComputerSessionMode = "observe" | "ask" | "autonomous";
export type ComputerSessionPhase =
  | "idle"
  | "observing"
  | "acting"
  | "paused_by_user"
  | "stopped";

export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ComputerWindowInfo {
  id: number;
  title: string;
  bounds: ScreenRect;
  focused: boolean;
}

export interface ComputerUiElement {
  id: number;
  role: string;
  name: string;
  automationId?: string;
  bounds: ScreenRect;
  center: { x: number; y: number };
  focused: boolean;
  enabled: boolean;
  scrollable: boolean;
  editable: boolean;
}

export interface ComputerCapabilities {
  supported: boolean;
  os: string;
  backend: string;
  screenCaptureSupported: boolean;
  inputInjectionSupported: boolean;
  windowListSupported: boolean;
  a11ySupported: boolean;
  virtualCursorSupported: boolean;
  overrideShortcut: string;
  permissions: {
    screen: boolean;
    accessibility: boolean;
    input: boolean;
  };
}

export interface ComputerFrame {
  imageDataUrl: string;
  width: number;
  height: number;
  displayBounds: ScreenRect;
  activeWindow?: string | null;
  capturedAtMs: number;
  elapsedMs: number;
}

export interface ComputerSessionSnapshot {
  sessionId?: string | null;
  phase: ComputerSessionPhase;
  mode: ComputerSessionMode;
  frameCount: number;
  actionCount: number;
  lastAction?: string | null;
  pausedReason?: string | null;
  lastCursorPos?: { x: number; y: number } | null;
  activeWindow?: string | null;
}

export type ComputerCoordSpace = "screen" | "frame";

export type ComputerAction =
  | { type: "move"; x?: number; y?: number; elementId?: number; coordSpace?: ComputerCoordSpace }
  | {
      type: "click";
      x?: number;
      y?: number;
      elementId?: number;
      coordSpace?: ComputerCoordSpace;
      button?: "left" | "right" | "middle";
      double?: boolean;
    }
  | {
      type: "scroll";
      x?: number;
      y?: number;
      elementId?: number;
      coordSpace?: ComputerCoordSpace;
      delta_y: number;
    }
  | { type: "type_text"; text: string }
  | { type: "key"; key: string }
  | { type: "focus_window"; windowId?: number; titleContains?: string }
  | { type: "minimize_window"; windowId?: number; titleContains?: string }
  | { type: "minimize_all"; excludeTitleContains?: string };

export interface ComputerActionResult {
  ok: boolean;
  action: string;
  error?: string | null;
  pausedByUser: boolean;
  minimizedCount?: number;
  focusedWindow?: string | null;
  resolvedTarget?: { x: number; y: number; source: "screen" | "frame" | "element"; elementId?: number };
  session: ComputerSessionSnapshot;
}
