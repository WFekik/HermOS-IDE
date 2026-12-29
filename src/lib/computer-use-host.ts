import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import readline from "readline";
import { commandsDisabledMessage } from "@/lib/workspace";
import type {
  ComputerAction,
  ComputerActionResult,
  ComputerCapabilities,
  ComputerCoordSpace,
  ComputerFrame,
  ComputerSessionMode,
  ComputerSessionPhase,
  ComputerSessionSnapshot,
  ComputerUiElement,
  ComputerWindowInfo,
  ScreenRect,
} from "@/lib/computer-use-types";

export type {
  ComputerAction,
  ComputerActionResult,
  ComputerCapabilities,
  ComputerCoordSpace,
  ComputerFrame,
  ComputerSessionMode,
  ComputerSessionPhase,
  ComputerSessionSnapshot,
  ComputerUiElement,
  ComputerWindowInfo,
  ScreenRect,
} from "@/lib/computer-use-types";

interface FrameMeta {
  width: number;
  height: number;
  displayBounds: ScreenRect;
}

interface HostRuntimeCache {
  uiElements: ComputerUiElement[];
  frameMeta: FrameMeta | null;
}

const gCache = globalThis as unknown as { __hermosCuRuntimeCache?: HostRuntimeCache };
const runtimeCache: HostRuntimeCache = (gCache.__hermosCuRuntimeCache ??= {
  uiElements: [],
  frameMeta: null,
});

export interface ResolvedPointerTarget {
  x: number;
  y: number;
  source: "screen" | "frame" | "element";
  elementId?: number;
}

/**
 * Pure coordinate resolver shared by host execution and unit tests.
 * Priority: explicit `elementId` from last UIA observe -> `coordSpace: "frame"`
 * mapped onto `displayBounds` -> raw virtual-screen coordinates.
 */
export function resolveComputerActionTarget(
  action: {
    x?: number;
    y?: number;
    elementId?: number;
    coordSpace?: ComputerCoordSpace;
  },
  elements: readonly ComputerUiElement[],
  frameMeta: FrameMeta | null,
): { ok: true; target: ResolvedPointerTarget } | { ok: false; error: string } {
  if (action.elementId !== undefined) {
    const match = elements.find((el) => el.id === action.elementId);
    if (!match) {
      return {
        ok: false,
        error: `Unknown or stale elementId ${action.elementId}. Call computer_observe first to refresh UI element ids.`,
      };
    }
    return {
      ok: true,
      target: {
        x: Math.round(match.center.x),
        y: Math.round(match.center.y),
        source: "element",
        elementId: match.id,
      },
    };
  }

  if (
    typeof action.x !== "number" ||
    !Number.isFinite(action.x) ||
    typeof action.y !== "number" ||
    !Number.isFinite(action.y)
  ) {
    return {
      ok: false,
      error: "Pointer action requires either elementId (recommended) or both numeric x and y coordinates.",
    };
  }

  if (action.coordSpace === "frame") {
    if (!frameMeta || frameMeta.width <= 0 || frameMeta.height <= 0) {
      return {
        ok: false,
        error: "coordSpace 'frame' requires a previous screenshot from computer_observe(includeScreenshot: true).",
      };
    }
    const { displayBounds, width, height } = frameMeta;
    const clampedX = Math.max(0, Math.min(width - 1, action.x));
    const clampedY = Math.max(0, Math.min(height - 1, action.y));
    const maxW = Math.max(1, displayBounds.width - 1);
    const maxH = Math.max(1, displayBounds.height - 1);
    const sx = width <= 1 ? displayBounds.x : displayBounds.x + Math.round((clampedX / (width - 1)) * maxW);
    const sy = height <= 1 ? displayBounds.y : displayBounds.y + Math.round((clampedY / (height - 1)) * maxH);
    return {
      ok: true,
      target: { x: sx, y: sy, source: "frame" },
    };
  }

  return {
    ok: true,
    target: { x: Math.round(action.x), y: Math.round(action.y), source: "screen" },
  };
}

interface HostSessionState {
  sessionId: string | null;
  phase: ComputerSessionPhase;
  mode: ComputerSessionMode;
  frameCount: number;
  actionCount: number;
  lastAction: string | null;
  pausedReason: string | null;
  lastCursorPos: { x: number; y: number } | null;
  activeWindow: string | null;
  escNeedsDrain: boolean;
  seq: number;
}

const g = globalThis as unknown as { __hermosCuHostState?: HostSessionState };
const state: HostSessionState = (g.__hermosCuHostState ??= {
  sessionId: null,
  phase: "idle",
  mode: "observe",
  frameCount: 0,
  actionCount: 0,
  lastAction: null,
  pausedReason: null,
  lastCursorPos: null,
  activeWindow: null,
  escNeedsDrain: true,
  seq: 0,
});

const MOUSE_OVERRIDE_PX = 24;
const PS_TIMEOUT_MS = 15_000;

const ALLOWED_KEY_VKS: Readonly<Record<string, number>> = {
  enter: 0x0d,
  return: 0x0d,
  esc: 0x1b,
  escape: 0x1b,
  tab: 0x09,
  backspace: 0x08,
  del: 0x2e,
  delete: 0x2e,
  space: 0x20,
  up: 0x26,
  arrowup: 0x26,
  down: 0x28,
  arrowdown: 0x28,
  left: 0x25,
  arrowleft: 0x25,
  right: 0x27,
  arrowright: 0x27,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pagedown: 0x22,
  ctrl: 0x11,
  control: 0x11,
  shift: 0x10,
  alt: 0x12,
  win: 0x5b,
  super: 0x5b,
  meta: 0x5b,
};

function parseKeyTokenToVk(token: string): number | null {
  const low = token.trim().toLowerCase();
  if (low in ALLOWED_KEY_VKS) return ALLOWED_KEY_VKS[low];
  if (low.startsWith("f") && low.length <= 3) {
    const n = Number.parseInt(low.slice(1), 10);
    if (Number.isInteger(n) && n >= 1 && n <= 12) return 0x70 + (n - 1);
  }
  if (low.length === 1) {
    const code = low.toUpperCase().charCodeAt(0);
    if ((code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a)) return code;
  }
  return null;
}

export function getHostComputerSnapshot(): ComputerSessionSnapshot {
  return { ...state };
}

export function getHostComputerCapabilities(): ComputerCapabilities {
  const disabled = commandsDisabledMessage();
  if (process.platform === "win32" && !disabled) {
    return {
      supported: true,
      os: "windows",
      backend: "Local Win32 Host (PowerShell Bridge)",
      screenCaptureSupported: true,
      inputInjectionSupported: true,
      windowListSupported: true,
      a11ySupported: true,
      virtualCursorSupported: false,
      overrideShortcut: "Esc Esc",
      permissions: {
        screen: true,
        accessibility: true,
        input: true,
      },
    };
  }
  return {
    supported: false,
    os: process.platform === "darwin" ? "macos" : process.platform === "linux" ? "linux" : process.platform,
    backend: disabled ? "Disabled by HERMOS_ENABLE_COMMANDS=false" : "Native Windows host required",
    screenCaptureSupported: false,
    inputInjectionSupported: false,
    windowListSupported: false,
    a11ySupported: false,
    virtualCursorSupported: false,
    overrideShortcut: "Esc Esc",
    permissions: {
      screen: false,
      accessibility: false,
      input: false,
    },
  };
}

export function startHostComputerSession(mode: ComputerSessionMode = "observe"): ComputerSessionSnapshot {
  state.seq += 1;
  state.sessionId = `cu-host-${state.seq}`;
  state.mode = mode;
  state.phase = "observing";
  state.frameCount = 0;
  state.actionCount = 0;
  state.lastAction = null;
  state.pausedReason = null;
  state.lastCursorPos = null;
  state.escNeedsDrain = true;
  runtimeCache.uiElements = [];
  runtimeCache.frameMeta = null;
  return getHostComputerSnapshot();
}

export function pauseHostComputerSession(reason = "Paused by user."): ComputerSessionSnapshot {
  if (state.phase === "observing" || state.phase === "acting") {
    state.phase = "paused_by_user";
    state.pausedReason = reason;
  }
  return getHostComputerSnapshot();
}

export function stopHostComputerSession(): ComputerSessionSnapshot {
  state.phase = "stopped";
  state.pausedReason = null;
  state.lastCursorPos = null;
  runtimeCache.uiElements = [];
  runtimeCache.frameMeta = null;
  return getHostComputerSnapshot();
}

// Warm persistent PowerShell worker compiled once per process, reading JSON-lines
// from stdin so untrusted strings never interpolate into shell syntax.
// String.raw is mandatory so regex/control escapes (\x00, \r\n, \[\], \.) reach
// PowerShell intact instead of turning into raw NUL/newline bytes.
const WIN32_PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
$script:UiaAvailable = $false
try {
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  $script:UiaAvailable = $true
} catch {
  $script:UiaAvailable = $false
}
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class HermosCu {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);

  public const int GWL_EXSTYLE = -20;
  public const int WS_EX_TOOLWINDOW = 0x00000080;
  public const int SW_MINIMIZE = 6;
  public const int SW_RESTORE = 9;
  public const uint KEYEVENTF_KEYUP = 0x0002;
  public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  public const uint MOUSEEVENTF_LEFTUP = 0x0004;
  public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
  public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
  public const uint MOUSEEVENTF_WHEEL = 0x0800;

  public class WinItem {
    public long id { get; set; }
    public string title { get; set; }
    public int x { get; set; }
    public int y { get; set; }
    public int width { get; set; }
    public int height { get; set; }
    public bool focused { get; set; }
    public bool minimized { get; set; }
    public bool toolWindow { get; set; }
  }

  public static List<WinItem> ListWindows() {
    var list = new List<WinItem>();
    var fg = GetForegroundWindow();
    EnumWindows((hwnd, l) => {
      if (list.Count >= 64) return false;
      if (!IsWindowVisible(hwnd)) return true;
      var sb = new StringBuilder(512);
      int len = GetWindowText(hwnd, sb, sb.Capacity);
      if (len <= 0) return true;
      var title = sb.ToString().Trim();
      if (title.Length == 0 || title == "Program Manager" || title == "HermOS Computer Bar") return true;
      RECT r;
      if (!GetWindowRect(hwnd, out r)) return true;
      int w = r.Right - r.Left;
      int h = r.Bottom - r.Top;
      if (w < 40 || h < 30) return true;
      bool isTool = (GetWindowLong(hwnd, GWL_EXSTYLE) & WS_EX_TOOLWINDOW) != 0;
      list.Add(new WinItem {
        id = hwnd.ToInt64(),
        title = title,
        x = r.Left, y = r.Top, width = w, height = h,
        focused = hwnd == fg,
        minimized = IsIconic(hwnd),
        toolWindow = isTool
      });
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static string ActiveTitle() {
    var fg = GetForegroundWindow();
    if (fg == IntPtr.Zero) return null;
    var sb = new StringBuilder(512);
    int len = GetWindowText(fg, sb, sb.Capacity);
    return len > 0 ? sb.ToString().Trim() : null;
  }

  public static int MinimizeAll(string excludeSub) {
    int count = 0;
    var ex = string.IsNullOrEmpty(excludeSub) ? null : excludeSub.ToLowerInvariant();
    foreach (var w in ListWindows()) {
      if (w.minimized || w.toolWindow) continue;
      if (ex != null && w.title.ToLowerInvariant().Contains(ex)) continue;
      if (ShowWindow(new IntPtr(w.id), SW_MINIMIZE)) count++;
    }
    return count;
  }

  public static int MinimizeMatch(long targetId, string titleContains) {
    int count = 0;
    var sub = string.IsNullOrEmpty(titleContains) ? null : titleContains.ToLowerInvariant();
    foreach (var w in ListWindows()) {
      if (w.minimized) continue;
      if (targetId != 0 && w.id == targetId) {
        if (ShowWindow(new IntPtr(w.id), SW_MINIMIZE)) count++;
      } else if (sub != null && w.title.ToLowerInvariant().Contains(sub)) {
        if (ShowWindow(new IntPtr(w.id), SW_MINIMIZE)) count++;
      }
    }
    return count;
  }

  public static string FocusMatch(long targetId, string titleContains) {
    var sub = string.IsNullOrEmpty(titleContains) ? null : titleContains.ToLowerInvariant();
    foreach (var w in ListWindows()) {
      bool hit = (targetId != 0 && w.id == targetId) || (sub != null && w.title.ToLowerInvariant().Contains(sub));
      if (!hit) continue;
      var hwnd = new IntPtr(w.id);
      if (w.minimized) {
        ShowWindow(hwnd, SW_RESTORE);
      }
      SetForegroundWindow(hwnd);
      return w.title;
    }
    return null;
  }
}
"@

function Get-UiElements([long]$targetHwnd, [int]$maxItems) {
  if (-not $script:UiaAvailable) { return @() }
  $limit = [Math]::Min(80, [Math]::Max(1, $maxItems))
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $hwnd = if ($targetHwnd -ne 0) { [IntPtr]$targetHwnd } else { [HermosCu]::GetForegroundWindow() }
  if ($hwnd -eq [IntPtr]::Zero) { return @() }
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
  if ($null -eq $root) { return @() }
  $allowed = @{
    'Edit' = $true; 'Document' = $true; 'Button' = $true; 'Hyperlink' = $true;
    'ComboBox' = $true; 'CheckBox' = $true; 'RadioButton' = $true; 'TabItem' = $true;
    'MenuItem' = $true; 'ListItem' = $true; 'TreeItem' = $true; 'Slider' = $true;
    'Spinner' = $true; 'SplitButton' = $true
  }
  $queue = New-Object System.Collections.Generic.Queue[object]
  $queue.Enqueue(@{ el = $root; depth = 0 })
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $out = New-Object System.Collections.Generic.List[object]
  $id = 0
  while ($queue.Count -gt 0 -and $out.Count -lt $limit -and $sw.ElapsedMilliseconds -lt 250) {
    $node = $queue.Dequeue()
    $el = $node.el
    $depth = $node.depth
    try {
      $cur = $el.Current
      if (-not $cur.IsOffscreen) {
        $rect = $cur.BoundingRectangle
        $w = [int][Math]::Round($rect.Width)
        $h = [int][Math]::Round($rect.Height)
        $role = if ($cur.ControlType) { $cur.ControlType.ProgrammaticName -replace '^ControlType\.', '' } else { '' }
        $isScrollable = $false
        $spObj = $null
        if ($role -eq 'Pane' -or $role -eq 'Document' -or $role -eq 'List' -or $role -eq 'Tree') {
          if ($el.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$spObj)) {
            $sp = [System.Windows.Automation.ScrollPattern]$spObj
            $isScrollable = [bool]($sp.Current.VerticallyScrollable -or $sp.Current.HorizontallyScrollable)
          }
        }
        $isEditable = ($role -eq 'Edit' -or $role -eq 'ComboBox' -or $role -eq 'Document')
        if (($allowed.ContainsKey($role) -or $isScrollable) -and $w -ge 8 -and $h -ge 8 -and -not [double]::IsInfinity($rect.X) -and -not [double]::IsInfinity($rect.Y)) {
          # Security: never read ValuePattern so passwords/tokens/form input values never leak.
          $rawName = if ($cur.Name) { ([string]$cur.Name) -replace '[\x00-\x1F\x7F]', ' ' } else { '' }
          $name = $rawName.Trim()
          if ($name.Length -gt 100) { $name = $name.Substring(0, 100) }
          $autoId = if ($cur.AutomationId) { ([string]$cur.AutomationId).Trim() } else { '' }
          if ($autoId.Length -gt 60) { $autoId = $autoId.Substring(0, 60) }
          if ($name.Length -gt 0 -or $autoId.Length -gt 0 -or $isEditable -or $isScrollable -or $cur.HasKeyboardFocus) {
            $id++
            $rx = [int][Math]::Round($rect.X)
            $ry = [int][Math]::Round($rect.Y)
            $out.Add([pscustomobject]@{
              id = $id
              role = $role
              name = $name
              automationId = if ($autoId.Length -gt 0) { $autoId } else { $null }
              bounds = [pscustomobject]@{ x = $rx; y = $ry; width = $w; height = $h }
              center = [pscustomobject]@{ x = [int]($rx + ($w / 2)); y = [int]($ry + ($h / 2)) }
              focused = [bool]$cur.HasKeyboardFocus
              enabled = [bool]$cur.IsEnabled
              scrollable = $isScrollable
              editable = $isEditable
            })
          }
        }
      }
      if ($depth -lt 6 -and $out.Count -lt $limit -and $sw.ElapsedMilliseconds -lt 250) {
        $child = $walker.GetFirstChild($el)
        while ($null -ne $child -and $sw.ElapsedMilliseconds -lt 250) {
          $queue.Enqueue(@{ el = $child; depth = $depth + 1 })
          $child = $walker.GetNextSibling($child)
        }
      }
    } catch {
      # Skip volatile/protected elements safely.
    }
  }
  return @($out)
}

function Write-Result($obj) {
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $obj -Compress -Depth 6))
  [Console]::Out.Flush()
}

while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  try {
    $req = $line | ConvertFrom-Json
    $op = $req.op

    if ($op -eq 'list_windows') {
      $wins = [HermosCu]::ListWindows() | Where-Object { -not $_.minimized -and -not $_.toolWindow } | ForEach-Object {
        [pscustomobject]@{
          id = $_.id
          title = $_.title
          bounds = [pscustomobject]@{ x = $_.x; y = $_.y; width = $_.width; height = $_.height }
          focused = $_.focused
        }
      }
      Write-Result @{ ok = $true; data = @($wins) }
    } elseif ($op -eq 'cursor') {
      $pt = New-Object HermosCu+POINT
      [void][HermosCu]::GetCursorPos([ref]$pt)
      $rawEsc = [HermosCu]::GetAsyncKeyState(0x1B)
      $esc = ($rawEsc -band 0x8001) -ne 0
      $escDown = ($rawEsc -band 0x8000) -ne 0
      Write-Result @{ ok = $true; data = [pscustomobject]@{ x = $pt.X; y = $pt.Y; esc = $esc; escDown = $escDown; activeWindow = [HermosCu]::ActiveTitle() } }
    } elseif ($op -eq 'capture') {
      $sw = [System.Diagnostics.Stopwatch]::StartNew()
      $bx = [HermosCu]::GetSystemMetrics(76)
      $by = [HermosCu]::GetSystemMetrics(77)
      $bw = [Math]::Max(1, [HermosCu]::GetSystemMetrics(78))
      $bh = [Math]::Max(1, [HermosCu]::GetSystemMetrics(79))
      $maxW = if ($req.maxWidth) { [Math]::Min(2560, [Math]::Max(320, [int]$req.maxWidth)) } else { 1024 }
      $outW = if ($bw -gt $maxW) { $maxW } else { $bw }
      $outH = if ($bw -gt $maxW) { [Math]::Max(1, [int][Math]::Floor(($bh * $maxW) / $bw)) } else { $bh }

      $bmp = New-Object System.Drawing.Bitmap($bw, $bh, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($bx, $by, 0, 0, (New-Object System.Drawing.Size($bw, $bh)))
      $g.Dispose()

      $finalBmp = $bmp
      if ($outW -ne $bw -or $outH -ne $bh) {
        $scaled = New-Object System.Drawing.Bitmap($outW, $outH, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
        $gs = [System.Drawing.Graphics]::FromImage($scaled)
        $gs.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::Low
        $gs.DrawImage($bmp, 0, 0, $outW, $outH)
        $gs.Dispose()
        $bmp.Dispose()
        $finalBmp = $scaled
      }

      $ms = New-Object System.IO.MemoryStream
      $finalBmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
      $finalBmp.Dispose()
      $b64 = [Convert]::ToBase64String($ms.ToArray())
      $ms.Dispose()
      $sw.Stop()
      Write-Result @{
        ok = $true
        data = [pscustomobject]@{
          imageDataUrl = "data:image/png;base64,$b64"
          width = $outW
          height = $outH
          displayBounds = [pscustomobject]@{ x = $bx; y = $by; width = $bw; height = $bh }
          activeWindow = [HermosCu]::ActiveTitle()
          capturedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
          elapsedMs = $sw.ElapsedMilliseconds
        }
      }
    } elseif ($op -eq 'move') {
      [void][HermosCu]::SetCursorPos([int]$req.x, [int]$req.y)
      Write-Result @{ ok = $true; data = [pscustomobject]@{ ok = $true; activeWindow = [HermosCu]::ActiveTitle() } }
    } elseif ($op -eq 'click') {
      [void][HermosCu]::SetCursorPos([int]$req.x, [int]$req.y)
      $btn = "$($req.button)".ToLowerInvariant()
      $down = [HermosCu]::MOUSEEVENTF_LEFTDOWN
      $up = [HermosCu]::MOUSEEVENTF_LEFTUP
      if ($btn -eq 'right') { $down = [HermosCu]::MOUSEEVENTF_RIGHTDOWN; $up = [HermosCu]::MOUSEEVENTF_RIGHTUP }
      elseif ($btn -eq 'middle') { $down = [HermosCu]::MOUSEEVENTF_MIDDLEDOWN; $up = [HermosCu]::MOUSEEVENTF_MIDDLEUP }
      [HermosCu]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
      [HermosCu]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
      if ($req.double) {
        [HermosCu]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
        [HermosCu]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
      }
      Write-Result @{ ok = $true; data = [pscustomobject]@{ ok = $true; activeWindow = [HermosCu]::ActiveTitle() } }
    } elseif ($op -eq 'scroll') {
      [void][HermosCu]::SetCursorPos([int]$req.x, [int]$req.y)
      $d = [Math]::Max(-1200, [Math]::Min(1200, [int]$req.delta_y))
      [HermosCu]::mouse_event([HermosCu]::MOUSEEVENTF_WHEEL, 0, 0, $d, [UIntPtr]::Zero)
      Write-Result @{ ok = $true; data = [pscustomobject]@{ ok = $true; activeWindow = [HermosCu]::ActiveTitle() } }
    } elseif ($op -eq 'key') {
      $vks = @($req.vks)
      foreach ($vk in $vks) {
        [HermosCu]::keybd_event([byte]$vk, 0, 0, [UIntPtr]::Zero)
      }
      for ($i = $vks.Count - 1; $i -ge 0; $i--) {
        [HermosCu]::keybd_event([byte]$vks[$i], 0, [HermosCu]::KEYEVENTF_KEYUP, [UIntPtr]::Zero)
      }
      Write-Result @{ ok = $true; data = [pscustomobject]@{ ok = $true; activeWindow = [HermosCu]::ActiveTitle() } }
    } elseif ($op -eq 'type_text') {
      $normalized = ([string]$req.text) -replace "\r\n", "\n" -replace "\r", "\n"
      $lines = $normalized -split "\n"
      for ($li = 0; $li -lt $lines.Count; $li++) {
        if ($lines[$li].Length -gt 0) {
          $escaped = $lines[$li] -replace '([+^%~(){}\[\]])', '{$1}'
          [System.Windows.Forms.SendKeys]::SendWait($escaped)
        }
        if ($li -lt $lines.Count - 1) {
          [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
        }
      }
      Write-Result @{ ok = $true; data = [pscustomobject]@{ ok = $true; activeWindow = [HermosCu]::ActiveTitle() } }
    } elseif ($op -eq 'minimize_all') {
      $n = [HermosCu]::MinimizeAll([string]$req.excludeTitleContains)
      Write-Result @{ ok = $true; data = [pscustomobject]@{ ok = $true; minimizedCount = $n; activeWindow = [HermosCu]::ActiveTitle() } }
    } elseif ($op -eq 'minimize_window') {
      $tid = if ($req.windowId) { [long]$req.windowId } else { 0L }
      $n = [HermosCu]::MinimizeMatch($tid, [string]$req.titleContains)
      Write-Result @{ ok = $true; data = [pscustomobject]@{ ok = $true; minimizedCount = $n; activeWindow = [HermosCu]::ActiveTitle() } }
    } elseif ($op -eq 'focus_window') {
      $tid = if ($req.windowId) { [long]$req.windowId } else { 0L }
      $title = [HermosCu]::FocusMatch($tid, [string]$req.titleContains)
      Write-Result @{ ok = $true; data = [pscustomobject]@{ ok = ($null -ne $title); focusedWindow = $title; activeWindow = [HermosCu]::ActiveTitle() } }
    } elseif ($op -eq 'ui_elements') {
      $tid = if ($req.windowId) { [long]$req.windowId } else { 0L }
      $maxItems = if ($req.maxElements) { [int]$req.maxElements } else { 60 }
      $els = Get-UiElements $tid $maxItems
      Write-Result @{ ok = $true; data = @($els) }
    } else {
      Write-Result @{ ok = $false; error = "Unsupported computer-use op: $op" }
    }
  } catch {
    Write-Result @{ ok = $false; error = $_.Exception.Message }
  }
}
`;

const SCRUBBED_WIN_ENV_KEYS = [
  "PATH",
  "SystemRoot",
  "PATHEXT",
  "COMSPEC",
  "SystemDrive",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
] as const;

function buildScrubbedWinEnv(): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const key of SCRUBBED_WIN_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  return env as unknown as NodeJS.ProcessEnv;
}

interface WorkerState {
  proc: ChildProcessWithoutNullStreams | null;
  rl: readline.Interface | null;
  pending: Array<{
    resolve: (line: string) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>;
  chain: Promise<unknown>;
  exitHookRegistered: boolean;
}

const gWorker = globalThis as unknown as { __hermosCuWorker?: WorkerState };
const worker: WorkerState = (gWorker.__hermosCuWorker ??= {
  proc: null,
  rl: null,
  pending: [],
  chain: Promise.resolve(),
  exitHookRegistered: false,
});

function teardownWorker(reason?: Error): void {
  const err = reason ?? new Error("Win32 Computer Use worker stopped.");
  while (worker.pending.length > 0) {
    const item = worker.pending.shift()!;
    clearTimeout(item.timer);
    item.reject(err);
  }
  worker.rl?.close();
  worker.rl = null;
  if (worker.proc) {
    try {
      worker.proc.kill();
    } catch {
      /* already exited */
    }
    worker.proc = null;
  }
}

function ensureWorker(): ChildProcessWithoutNullStreams {
  if (worker.proc && !worker.proc.killed && worker.proc.exitCode === null) {
    return worker.proc;
  }
  if (!worker.exitHookRegistered && typeof process !== "undefined") {
    worker.exitHookRegistered = true;
    process.once("beforeExit", () => teardownWorker());
    process.once("SIGINT", () => teardownWorker());
    process.once("SIGTERM", () => teardownWorker());
  }

  const proc = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WIN32_PS_SCRIPT],
    {
      windowsHide: true,
      env: buildScrubbedWinEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const rl = readline.createInterface({ input: proc.stdout });
  proc.stderr.resume();
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const item = worker.pending.shift();
    if (!item) return;
    clearTimeout(item.timer);
    item.resolve(trimmed);
  });
  proc.on("exit", () => {
    if (worker.proc === proc) {
      teardownWorker(new Error("Win32 Computer Use worker exited unexpectedly."));
    }
  });
  proc.on("error", (err) => {
    if (worker.proc === proc) {
      teardownWorker(err instanceof Error ? err : new Error(String(err)));
    }
  });
  worker.proc = proc;
  worker.rl = rl;
  return proc;
}

async function runWin32Op<T>(payload: Record<string, unknown>): Promise<T> {
  const disabled = commandsDisabledMessage();
  if (disabled) throw new Error(disabled);
  if (process.platform !== "win32") {
    throw new Error("Local Computer Use host is currently supported on Windows only.");
  }

  const task = worker.chain.then(async () => {
    const proc = ensureWorker();
    const raw = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        teardownWorker(new Error("Win32 Computer Use helper timed out."));
      }, PS_TIMEOUT_MS);
      worker.pending.push({ resolve, reject, timer });
      proc.stdin.write(`${JSON.stringify(payload)}\n`, "utf8", (err) => {
        if (err) {
          teardownWorker(err);
        }
      });
    });
    const parsed = JSON.parse(raw) as { ok?: boolean; data?: T; error?: string };
    if (!parsed.ok) {
      throw new Error(parsed.error || "Win32 Computer Use operation failed.");
    }
    return parsed.data as T;
  });

  worker.chain = task.catch(() => {});
  return task;
}

export async function listHostComputerWindows(): Promise<ComputerWindowInfo[]> {
  const res = await runWin32Op<ComputerWindowInfo[] | ComputerWindowInfo>({ op: "list_windows" });
  const list = Array.isArray(res) ? res : res ? [res] : [];
  return list.sort((a, b) => Number(b.focused) - Number(a.focused));
}

export async function captureHostComputerFrame(maxWidth = 1024): Promise<ComputerFrame> {
  const frame = await runWin32Op<ComputerFrame>({ op: "capture", maxWidth });
  state.frameCount += 1;
  if (frame.activeWindow) state.activeWindow = frame.activeWindow;
  runtimeCache.frameMeta = {
    width: frame.width,
    height: frame.height,
    displayBounds: frame.displayBounds,
  };
  return frame;
}

export async function listHostComputerUiElements(
  windowId?: number,
  maxElements = 60,
): Promise<ComputerUiElement[]> {
  try {
    const res = await runWin32Op<ComputerUiElement[] | ComputerUiElement>({
      op: "ui_elements",
      windowId: windowId ?? 0,
      maxElements: Math.min(80, Math.max(1, maxElements)),
    });
    const list = Array.isArray(res) ? res : res ? [res] : [];
    runtimeCache.uiElements = list;
    return list;
  } catch {
    runtimeCache.uiElements = [];
    return [];
  }
}

export async function executeHostComputerAction(
  action: ComputerAction,
  opts?: { allowImplicitSession?: boolean },
): Promise<ComputerActionResult> {
  // Agent tool calls may implicitly start an uninitialized (`idle`) session
  // once `command.run` permission is granted, but must NEVER override an
  // explicit user `pause` or `stop` (or `observe`-only mode).
  if (opts?.allowImplicitSession && state.phase === "idle") {
    startHostComputerSession("ask");
  }

  if (state.phase === "idle" || state.phase === "stopped") {
    return {
      ok: false,
      action: "blocked",
      error: "Computer Use session is not active. Start a session first.",
      pausedByUser: false,
      session: getHostComputerSnapshot(),
    };
  }
  if (state.phase === "paused_by_user") {
    return {
      ok: false,
      action: "blocked",
      error: state.pausedReason ?? "Computer Use session is paused by user.",
      pausedByUser: true,
      session: getHostComputerSnapshot(),
    };
  }
  if (state.mode === "observe") {
    return {
      ok: false,
      action: "blocked",
      error: "Session is in Observe-only mode; switch to Ask or Auto to perform actions.",
      pausedByUser: false,
      session: getHostComputerSnapshot(),
    };
  }

  try {
    const cursorCheck = await runWin32Op<{
      x: number;
      y: number;
      esc: boolean;
      escDown?: boolean;
      activeWindow?: string | null;
    }>({ op: "cursor" });

    // Ignore stale sticky GetAsyncKeyState 0x0001 bit left over from before
    // this session started; still honor a physically held Esc (0x8000).
    const escTriggered = state.escNeedsDrain ? Boolean(cursorCheck.escDown) : cursorCheck.esc;
    state.escNeedsDrain = false;

    if (escTriggered) {
      pauseHostComputerSession("Paused via Esc override.");
      return {
        ok: false,
        action: "override_pause",
        error: state.pausedReason,
        pausedByUser: true,
        session: getHostComputerSnapshot(),
      };
    }

    if (
      state.lastCursorPos &&
      (action.type === "move" || action.type === "click" || action.type === "scroll")
    ) {
      const dx = Math.abs(cursorCheck.x - state.lastCursorPos.x);
      const dy = Math.abs(cursorCheck.y - state.lastCursorPos.y);
      if (dx > MOUSE_OVERRIDE_PX || dy > MOUSE_OVERRIDE_PX) {
        pauseHostComputerSession("Paused automatically because you moved the mouse.");
        return {
          ok: false,
          action: "override_pause",
          error: state.pausedReason,
          pausedByUser: true,
          session: getHostComputerSnapshot(),
        };
      }
    }

    state.phase = "acting";
    let label = String(action.type);
    let placedCursor: { x: number; y: number } | null = null;
    let resolvedTarget: ComputerActionResult["resolvedTarget"] | undefined;
    let res: {
      ok: boolean;
      minimizedCount?: number;
      focusedWindow?: string | null;
      activeWindow?: string | null;
    };

    if (action.type === "key") {
      const parts = action.key
        .split("+")
        .map((s) => s.trim())
        .filter(Boolean);
      if (parts.length === 0 || parts.length > 4) {
        if (state.phase === "acting") state.phase = "observing";
        return {
          ok: false,
          action: "failed",
          error: `Unsupported key chord: ${action.key}`,
          pausedByUser: false,
          session: getHostComputerSnapshot(),
        };
      }
      const vks: number[] = [];
      for (const p of parts) {
        const vk = parseKeyTokenToVk(p);
        if (vk === null) {
          if (state.phase === "acting") state.phase = "observing";
          return {
            ok: false,
            action: "failed",
            error: `Unsupported key token: ${p}`,
            pausedByUser: false,
            session: getHostComputerSnapshot(),
          };
        }
        vks.push(vk);
      }
      res = await runWin32Op({ op: "key", vks });
      label = `key(${action.key})`;
    } else if (action.type === "type_text") {
      if (action.text.length > 2000) {
        if (state.phase === "acting") state.phase = "observing";
        return {
          ok: false,
          action: "failed",
          error: "Text payload exceeds 2000 character safety cap.",
          pausedByUser: false,
          session: getHostComputerSnapshot(),
        };
      }
      res = await runWin32Op({ op: "type_text", text: action.text });
      label = `type_text(${action.text.length} chars)`;
    } else if (action.type === "move") {
      const targetRes = resolveComputerActionTarget(
        action,
        runtimeCache.uiElements,
        runtimeCache.frameMeta,
      );
      if (!targetRes.ok) {
        if (state.phase === "acting") state.phase = "observing";
        return {
          ok: false,
          action: "failed",
          error: targetRes.error,
          pausedByUser: false,
          session: getHostComputerSnapshot(),
        };
      }
      resolvedTarget = targetRes.target;
      res = await runWin32Op({ op: "move", x: targetRes.target.x, y: targetRes.target.y });
      placedCursor = { x: targetRes.target.x, y: targetRes.target.y };
      label = `move(${targetRes.target.x}, ${targetRes.target.y})`;
    } else if (action.type === "click") {
      const targetRes = resolveComputerActionTarget(
        action,
        runtimeCache.uiElements,
        runtimeCache.frameMeta,
      );
      if (!targetRes.ok) {
        if (state.phase === "acting") state.phase = "observing";
        return {
          ok: false,
          action: "failed",
          error: targetRes.error,
          pausedByUser: false,
          session: getHostComputerSnapshot(),
        };
      }
      resolvedTarget = targetRes.target;
      res = await runWin32Op({
        op: "click",
        x: targetRes.target.x,
        y: targetRes.target.y,
        button: action.button ?? "left",
        double: Boolean(action.double),
      });
      placedCursor = { x: targetRes.target.x, y: targetRes.target.y };
      label = `${action.double ? "double_" : ""}click(${targetRes.target.x}, ${targetRes.target.y}, ${action.button ?? "left"})`;
    } else if (action.type === "scroll") {
      const targetRes = resolveComputerActionTarget(
        action,
        runtimeCache.uiElements,
        runtimeCache.frameMeta,
      );
      if (!targetRes.ok) {
        if (state.phase === "acting") state.phase = "observing";
        return {
          ok: false,
          action: "failed",
          error: targetRes.error,
          pausedByUser: false,
          session: getHostComputerSnapshot(),
        };
      }
      resolvedTarget = targetRes.target;
      res = await runWin32Op({
        op: "scroll",
        x: targetRes.target.x,
        y: targetRes.target.y,
        delta_y: action.delta_y,
      });
      placedCursor = { x: targetRes.target.x, y: targetRes.target.y };
      label = `scroll(${targetRes.target.x}, ${targetRes.target.y}, ${action.delta_y})`;
    } else if (action.type === "focus_window") {
      res = await runWin32Op({
        op: "focus_window",
        windowId: action.windowId ?? 0,
        titleContains: action.titleContains ?? "",
      });
      label = res.ok
        ? `focus_window(${res.focusedWindow ?? action.titleContains ?? action.windowId ?? ""})`
        : "focus_window(not found)";
    } else if (action.type === "minimize_all") {
      res = await runWin32Op({
        op: "minimize_all",
        excludeTitleContains: action.excludeTitleContains ?? "",
      });
      label = `minimize_all(${res.minimizedCount ?? 0} windows)`;
    } else if (action.type === "minimize_window") {
      res = await runWin32Op({
        op: "minimize_window",
        windowId: action.windowId ?? 0,
        titleContains: action.titleContains ?? "",
      });
      label = `minimize_window(${res.minimizedCount ?? 0} matched)`;
    } else {
      if (state.phase === "acting") state.phase = "observing";
      return {
        ok: false,
        action: "failed",
        error: "Unsupported computer action.",
        pausedByUser: false,
        session: getHostComputerSnapshot(),
      };
    }

    state.actionCount += 1;
    state.lastAction = label;
    if (placedCursor) state.lastCursorPos = placedCursor;
    if (res.activeWindow !== undefined) state.activeWindow = res.activeWindow ?? null;
    if (state.phase === "acting") state.phase = "observing";

    return {
      ok: Boolean(res.ok),
      action: label,
      error: res.ok ? null : "Target window not found or action failed.",
      pausedByUser: false,
      minimizedCount: res.minimizedCount,
      ...(res.focusedWindow !== undefined ? { focusedWindow: res.focusedWindow } : {}),
      ...(resolvedTarget ? { resolvedTarget } : {}),
      session: getHostComputerSnapshot(),
    };
  } catch (err) {
    if (state.phase === "acting") state.phase = "observing";
    return {
      ok: false,
      action: "failed",
      error: err instanceof Error ? err.message : String(err),
      pausedByUser: false,
      session: getHostComputerSnapshot(),
    };
  }
}
