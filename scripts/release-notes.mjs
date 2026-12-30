// Shared release notes definitions for GitHub Releases and Microsoft Store submissions.
// Single source of truth: GitHub uses full Markdown via getReleaseBody(tag), while
// Partner Center ("What's new in this version") receives plain-text highlights capped at 1,500 chars.

const MSSTORE_RELEASE_NOTES_MAX_CHARS = 1500;

export function getReleaseBody(tag) {
  if (tag === "v2.0.4" || tag === "2.0.4") {
    return `### HermOS IDE v2.0.4 — Native Floating Bar Fixes, Chat Peek Layering, Live Computer Use Context & Queued Provider Timeouts

100% Local-first architecture with zero remote telemetry. Autonomous subagent execution, MCP client, native desktop control, and integrated browser tooling.

#### Highlights
- **Native Floating Computer Bar Fixes**: Fixed the malformed mini-bar URL query in the Tauri shell (preventing the full IDE from loading inside the pill), added true transparent pre-paint boot (\`Color(0, 0, 0, 0)\`, SSR \`initialMiniBar\` split, \`data-mini-bar\` styling, skipped updater checks/toasts inside the pill), guarded minimize/restore transitions against spurious \`Resized\` events, closed the floating bar cleanly when the main window closes, and added top-right anchored resize on collapse/expand (\`64×68\` orb / \`440×68\` bar) with reliable drag handling.
- **Chat Peek Over Native Browser Pane**: Added \`data-state="open"\` region-clipping integration, \`useLayoutEffect\` sidebar width tracking, and style-change clip re-sync so the Chat Peek Drawer floats cleanly above the native WebView2 browser pane in fullscreen/collapsed chat mode.
- **Live Computer Use Awareness & Compact Agent Harness**: Dynamically injects live Computer Use state (phase, mode, active window, \`Esc Esc\` override) into the agent system prompt when active or paused, refreshes mid-run on state changes, adds \`computer_observe\`/\`computer_action\` to the composer tool catalog, and tightens \`BASE_SYSTEM_RULES\` into a compact, loop-oriented harness with explicit recovery and verification rules.
- **Queued Provider Timeout & Connection Hardening**: Added shared per-provider stream deadlines (\`resolveProviderStreamTimeouts\`) giving queued cloud endpoints (\`nvidia\`, \`openrouter\`, \`kilo\`, \`zen\`) 8 min headers/prefill patience and 3 min mid-stream idle patience across both main and subagent loops, disabled \`undici\`'s hidden 300s default \`headersTimeout\`/\`bodyTimeout\` in favor of explicit JS deadlines, and extended keep-alive pooling for warmer TLS reuse.

#### Downloads & Verification
- **Windows (Signed · Recommended)**: [Microsoft Store](https://apps.microsoft.com/detail/9NJXKNSS00WQ) — updates are delivered by the Store.
- **Windows (Direct · Unsigned)**: NSIS \`.exe\` and MSI \`.msi\` installers below auto-update via GitHub Releases (SmartScreen warning expected; same app as the Store edition).
- **macOS & Linux**: Universal \`.dmg\` and \`.deb\` installers below with minisign auto-update signatures and \`SHA256SUMS\`.`;
  }
  if (tag === "v1.7.0" || tag === "1.7.0") {
    return `### HermOS IDE ${tag}

Local-first desktop IDE with autonomous subagent execution, native OOXML/PDF editing, integrated browser control, and offline-ready plugins, skills, and MCP catalogs.

#### Highlights
- **Native Office & PDF Editing**: Edit \`.docx\`, \`.pptx\`, \`.xlsx\`, and \`.pdf\` natively with atomic saves, magic-byte checks, optimistic concurrency, and light/dark theming.
- **Word-Faithful Charts & Tables**: DOCX charts render with full borders, log/linear scales, gridlines, readable labels, live SVG resize re-rendering, saved extents, full-area hover/select sensing, hidden stale blue selection rects, and merged-cell handle clipping.
- **PPTX & XLSX Polish**: Richer PPTX typography, spacing, bullets, opacity, rotation, borders, and shadows; XLSX charts/images use \`grab\`/\`grabbing\` drag-move and 8-handle zoom-safe resize boxes.
- **Accurate PDF Inline Editing**: Offline-bundled EmbedPDF WASM/workers, Shadow DOM stage-surface coordinate alignment, and a flush inline text editor with undo/revert rollback.
- **Real \`/\` & \`@\` Composer Commands**: Replaced hardcoded agent presets with actionable \`/\` commands (\`/compact\`, \`/git\`, \`/context\`, \`/files\`, \`/mode\`, \`/model\`, \`/clear\`, \`/help\`) and live \`@\` mentions.
- **Alerts, Theme & UX**: Added Web Audio agent/subagent chimes with Settings controls, refreshed monochrome cyan branding, F11 fullscreen, smoother Office panel resizing, and neutral failed commands.
- **AI Runtime & Security**: Retained compaction file snapshots, Ollama native replay/\`num_ctx\`, accurate post-compaction usage ring, consolidated Dependabot trees, and safe npm/Cargo upgrades (0 high/critical npm vulns).

#### Downloads & Verification
Windows: install from the [Microsoft Store](https://apps.microsoft.com/detail/9NJXKNSS00WQ) - updates are delivered by the Store. macOS and Linux installers continue to be published here, with auto-update integrity covered by minisign signatures.`;
  }
  if (tag === "v1.6.2" || tag === "1.6.2") {
    return `### HermOS IDE ${tag}

Local-first desktop IDE with autonomous subagent execution, native OOXML editing, integrated browser control, and offline-ready plugins, skills, and MCP catalogs.

#### Highlights
- **macOS Splash Hang Fix**: macOS now loads the local backend through \`http://localhost:<port>\` first — a host WKWebView/CFNetwork exempts from the system proxy and a valid ATS exception domain — and automatically falls back to \`http://127.0.0.1:<port>\` if needed. The startup watchdog also surfaces clear proxy/VPN/firewall bypass guidance if neither loopback host commits.
- **macOS Universal Prisma Engines**: Universal macOS builds now ensure both x86_64 and arm64 Prisma query engines are downloaded and copied into the generated \`.prisma/client\` directory where Prisma Client actually resolves them at runtime, so Apple Silicon installs keep working database-backed flows.

#### Downloads & Verification
macOS installers and signatures are signed with the HermOS Tauri release key. Auto-update integrity is covered by minisign signatures.`;
  }
  if (tag === "v1.6.1" || tag === "1.6.1") {
    return `### HermOS IDE ${tag}

Local-first desktop IDE with autonomous subagent execution, native OOXML editing, integrated browser control, and offline-ready plugins, skills, and MCP catalogs.

#### Highlights
- **macOS Splash Hang Fix**: The macOS app bundle now declares loopback-only App Transport Security exceptions (\`NSAllowsLocalNetworking\` plus \`127.0.0.1\` / \`localhost\` exception domains), allowing WKWebView to load the local Next.js backend over HTTP instead of stalling on the splash screen.
- **Startup Commit Watchdog**: The desktop shell now verifies that the backend document actually commits after the splash redirect, retries native navigation once if it does not, and shows a clear startup error instead of leaving the splash on screen forever.

#### Downloads & Verification
macOS installers and signatures are signed with the HermOS Tauri release key. Auto-update integrity is covered by minisign signatures.`;
  }
  if (tag === "v1.6.0" || tag === "1.6.0") {
    return `### HermOS IDE ${tag}

Local-first desktop IDE with autonomous subagent execution, native OOXML editing, integrated browser control, and offline-ready plugins, skills, and MCP catalogs.

#### Highlights
- **macOS Backdrop Blur Fix**: Disables backdrop-filter blur on macOS desktop (TitleBarStyle::Overlay) to prevent frame presentation stalls in WebKit/wry (#1848). Persistent top and composer bars stay opaque, and native traffic-light window controls are gated on mount to avoid SSR hydration mismatches.
- **Splash Screen Slow-Boot Hints**: Splash now shows a transient hint only when boot stalls (>4s), replacing the permanent "initializing" status. Redirect guard via \`window.__hermosRedirecting\` prevents duplicate splash→backend navigations, and the Rust side coordinates a shared navigation flag so the WebView never evaluates a redirect twice.
- **Image Rejection Preserves Tools**: When a provider rejects an image/vision payload (400/413/415/422), tools are kept intact for the outer text-only fallback instead of being stripped. Applies to OpenAI-compatible, Ollama, and Anthropic streaming paths. History images are disabled after a rejection so the retry proceeds text-only.
- **Attachment Previews & Document Extraction**: Inline vision is limited to PNG/JPEG/GIF/WebP (5 MB cumulative budget). Office/PDF attachments uploaded outside the workspace get actionable placeholder text, and \`extractAttachmentPreviewAsync\` softly extracts docx text via the OOXML viewer when available.
- **Chat Scroll Stability**: Virtualized scroll container uses \`overflow-anchor:none\` to prevent anchor jumps while streaming long assistant responses.
- **Composer Attachment Type**: Uploaded attachments now carry \`uploadedType\` from the server response so the persisted type reflects the actual stored media type rather than the client guess.

#### Downloads & Verification
Windows: install from the [Microsoft Store](https://apps.microsoft.com/detail/9NJXKNSS00WQ) - updates are delivered by the Store. macOS and Linux installers continue to be published here, with auto-update integrity covered by minisign signatures.`;
  }
  if (tag === "v1.5.0" || tag === "1.5.0") {
    return `### HermOS IDE ${tag}

Local-first desktop IDE with autonomous subagent execution, native OOXML editing, integrated browser control, and offline-ready plugins, skills, and MCP catalogs.

#### Highlights
- **Agent Context Fidelity**: Separate reasoning is no longer inlined into assistant content on OpenAI or Anthropic paths, and Anthropic replays only signed thinking blocks — no reasoning echoed back as visible text. Subagent duplicate-read notes now distinguish "still in context" from "cleared by pruning", so workers consolidate instead of endlessly re-reading after compaction.
- **One Truth for Context Budget**: The context ring, the compaction trigger, and history truncation now share a single reserve-adjusted budget, so the meter no longer disagrees with the engine. Compaction starts near the real window limit (≈81% with the default 15% reserve, matching OpenCode's headroom) instead of while most of the window is still free, the output reserve is exposed in Settings, and regeneration runs with the same context policy as a normal turn.
- **Reliable File Reads**: \`read_file\` reports the file length and continuation offset, auto-continues limit-only follow-ups from where the last read stopped, normalizes common range aliases, and stops cleanly at EOF instead of re-reading the head.
- **Windows Shell Commands**: \`run_command\` on Windows now adapts POSIX \`&&\`/\`||\` chaining and a trailing background \`&\` into PowerShell 5.1-safe guarded statements instead of failing with a parser error.
- **MCP, Plugin & Skill Boundaries**: \`mcp_call\` enforces the session's server allowlist, and an empty allowlist now denies every server just like discovery. \`create_skill\` blocks non-API hook handlers, stdio MCP configs can no longer inject \`PATH\`/\`NODE_OPTIONS\`/\`LD_PRELOAD\`-style variables, catalog fetches go through the SSRF guard, and skill imports re-verify containment against real paths.
- **Loopback & API Hardening**: The request gate fails closed when \`HOSTNAME\` is unset in every mode, the dev server launches with \`HOSTNAME=127.0.0.1\`, \`TRUST_PROXY\` uses the right-most forwarded hop, and loopback checks accept strict IPv4-mapped IPv6 forms only. Negative \`Content-Length\` values are rejected, and \`/api/auth/me\` and MCP server routes are rate-limited.
- **Chat & UI Reliability**: Scroll position is restored correctly after switching through an empty conversation, browser-pane SSE subscriptions no longer churn when toggling the inspector, subagent reports collapse to a clean "messaged from" divider with failed/cancelled status and legacy-name handling, and terminal output caching is bounded.
- **Editor & Panel Performance**: Fast scroll in large files now shows plain text until scrolling settles, then re-tokenizes; terminal tab closing uses pure state updates, and conversation stream frame parsing no longer recreates per render.
- **Desktop Shell Hardening**: Main-window navigation is pinned to the booted sidecar port, health-probe tokens are checked in headers only, webview internal scrubbing runs for the full document lifetime, and startup logs are capped. Failed-boot dialogs wait for acknowledgement, and legacy uninstaller sweeps target only known install directories.
- **Updater & Release Integrity**: The Windows orphan-node cleanup matches \`ExecutablePath\` with single-backslash PowerShell wildcards (or the sweep silently missed processes), \`latest.json\` and \`SHA256SUMS\` merge across platform jobs and re-runs replace their own stale signatures, updater check-timeout timers are cleared, and exhausted \`npm ci\` retries now fail the pipeline step. Lint runs as a warning ratchet at the current baseline.

#### Downloads & Verification
Windows: install from the [Microsoft Store](https://apps.microsoft.com/detail/9NJXKNSS00WQ) - updates are delivered by the Store. macOS and Linux installers continue to be published here, with auto-update integrity covered by minisign signatures.`;
  }
  if (tag === "v1.4.0" || tag === "1.4.0") {
    return `### HermOS IDE ${tag}

Local-first desktop IDE with autonomous subagent execution, native OOXML editing, integrated browser control, and offline-ready plugins, skills, and MCP catalogs.

#### Highlights
- **Compaction Keeps the Tool Record**: Compaction transcripts now render native tool calls (commands, file paths, artifact locations) into summaries instead of silently dropping them — resumed agents keep canonical artifact paths and command history across compactions.
- **Subagent Isolation Fixes**: Subagents can no longer overwrite or auto-clear the parent conversation's todo list; subagent timeout reporting now reflects actual worker outcomes, and long-running background command cards reconcile regardless of age.
- **Live Context Meter**: The context ring updates during generation via throttled estimated usage (previously frozen until iteration end), and unmeasured providers no longer reset the reading to zero at turn end.
- **Stream Lifecycle Hardening**: Fixed a stop→send race that could freeze a fresh stream, capped every SSE endpoint per user (429 + Retry-After), deduped subagent refreshes, and removed the duplicate detached-run polling that re-downloaded full transcripts every 5 seconds.
- **Bounded Memory Everywhere**: Multipart uploads, provider responses, and downloads are now size-capped/streamed instead of buffered whole into heap; remaining GET endpoints gained rate limits; chat stop verifies conversation ownership.
- **Large-File Editor Performance**: Incremental line splicing instead of full re-splits per keystroke, caret math from pre-split lines, plain-text overlay during fast scrolls with highlight on settle, reduced virtualization overscan, instant minimap dragging, and a debounced stage-width scan — scrolling and typing in 10k-line files stay smooth.
- **Dead-Code Sweep**: Removed orphaned modules, dead store actions, and duplicated route/model-config logic (~1,400+ lines), leaving the tree leaner for the next release cycle.

#### Downloads & Verification
Windows: install from the [Microsoft Store](https://apps.microsoft.com/detail/9NJXKNSS00WQ) - updates are delivered by the Store. macOS and Linux installers continue to be published here, with auto-update integrity covered by minisign signatures.`;
  }
  if (tag === "v1.3.0" || tag === "1.3.0") {
    return `### HermOS IDE ${tag}

Local-first desktop IDE with autonomous subagent execution, native OOXML editing, integrated browser control, and offline-ready plugins, skills, and MCP catalogs.

#### Highlights
- **Agent Loop Reliability**: Agent steps now replay in exact stream order — each step's reasoning, tool calls, and results stay paired and sequential — so agents advance on their previous reads and tool outputs instead of re-deriving the task or re-reading files they already examined. Tool outputs from the current turn are protected from pruning until the turn completes.
- **Honest Context Accounting**: Token estimates mirror what is actually sent (tool-call arguments counted at wire size, only sent reasoning counted, provider-measured prompt usage feeding headroom decisions), eliminating premature pruning and compaction that forced agents to redo finished work and waste tokens.
- **Context Overflow Self-Healing**: Provider-reported context limits are learned and applied mid-run; an overflow now compacts against the real cap and retries the step instead of failing the run, and background compaction precompute swaps in without stalling.
- **Doom-Loop Guard**: Identical tool calls are warned once at three repeats and hard-blocked at the sixth, in both the main agent and subagents — runaway re-read/retry loops stop with an actionable error instead of burning tokens indefinitely.
- **Pair-Safe Context Fitting**: When history must shrink to fit the window, whole tool call/result groups are dropped together and the current turn's working set is summarized rather than silently cleared.

#### Downloads & Verification
Windows: install from the [Microsoft Store](https://apps.microsoft.com/detail/9NJXKNSS00WQ) - updates are delivered by the Store. macOS and Linux installers continue to be published here, with auto-update integrity covered by minisign signatures.`;
  }
  if (tag === "v1.2.0" || tag === "1.2.0") {
    return `### HermOS IDE ${tag}

Local-first desktop IDE with autonomous subagent execution, native OOXML editing, integrated browser control, and offline-ready plugins, skills, and MCP catalogs.

#### Highlights
- **Percentage Context Governance**: Retention settings are now percentages of the selected model's context window (protection window, compaction buffer, output cap) with one shared resolver behind the UI, validation, and engine — the same settings behave identically on a 16k local model and a 1M-token cloud model.
- **Native Browser Pane**: On Windows the browser tab renders in a real embedded webview — scrolling, typing, and animation stay native-smooth with no frame encoding. The agent attaches lazily to the exact page you see, popups open as tabs, navigation syncs both ways, and the agent's cursor is mirrored inside the page. Menus, popovers, dialogs, and tooltips now open instantly above the intact pane through exact window-region holes that track the overlay's final placement — no delayed pop-in, no visible rectangular frame, and the page never moves or blacks out.
- **Single Browser Renderer**: The legacy screencast preview path was removed entirely — one native rendering path on desktop, no quality switching, no mid-stream transport fallbacks, and no second render of the same page. Web and non-Windows desktop sessions get a clean unavailable state with one-click handoff to the system browser.
- **Browser Reliability**: Deterministic launches (no stale-daemon adoption, no silent command retries), single-flight stream connections with bounded reconnect, and identity-checked native bindings — errors surface immediately instead of freezing or silently driving the wrong page. The first URL opened in a fresh pane now attaches on the first try (no startup-handshake failure, no invisible fallback launch), pinned sessions can never fall through to an unpinned command, and orphaned browser daemons are swept at startup.
- **Time-Aware Conversations**: User turns and tool results carry local timestamps, the system prompt states current time, and compaction summaries keep a chronological Timeline — the agent can reason about what happened when, even after compaction.
- **Unified Compaction**: Manual \`/compact\` now runs the exact automatic pipeline (shared planner, preserved-tail selection, incremental summaries, held background precompute reuse) and accepts an optional focus, e.g. \`/compact keep the failing test output\`.
- **Hot-Provider Resilience**: Rate limits and overloaded providers get a wide retry ladder with cumulative backoff budgets across the agent, subagents, and summary calls; output-truncated answers now continue instead of ending mid-thought.
- **Queued & Reattached Runs**: Queued messages clear their mark the moment the model reads them (and restore if the run fails), and dropped streams reattach with sliding-deadline polling that never declares a still-running agent finished.
- **Subagent Fidelity**: Workers inherit the parent's context governance and MCP allowlist, see workspace skills, and deliver complete multi-segment reports; per-message timestamps show in the subagent panel.
- **Security Hardening**: Nonce-based Content-Security-Policy (no inline-script allowance), restart-persistent rate limits, a blocking high-severity audit gate in CI, and one-click database backup download in Settings → Security.
- **Performance**: Anthropic prefix caching for long histories, memoized secret scrubbing and token estimation, and a measured compaction planner shared by every path.

#### Downloads & Verification
Windows: install from the [Microsoft Store](https://apps.microsoft.com/detail/9NJXKNSS00WQ) - updates are delivered by the Store. macOS and Linux installers continue to be published here, with auto-update integrity covered by minisign signatures.`;
  }
  if (tag === "v1.1.9" || tag === "1.1.9") {
    return `### HermOS IDE ${tag}

Local-first desktop IDE with autonomous subagent execution, native OOXML editing, integrated browser control, and offline-ready plugins, skills, and MCP catalogs.

#### Highlights
- **Agent Browser Control & Lock**: The Browser panel locks for the whole agent run, its activity trail (tool, URL, status, timestamps) now lives in the panel header instead of the chat transcript, and one Stop control releases the lock, kills the in-flight browser process, and tells the agent to stop using the browser.
- **Subagent Stop & Cancellation**: Subagents can be stopped from the panel card or chat header; the terminal \`cancelled\` state resolves awaiters, delivers a cancelled report, clears stuck approvals, and releases the subagent's browser scope.
- **Resilient Mentions & Slash Commands**: \`@file\`, \`@folder\`, \`@skill\`, \`@mcp\`, \`@agent\`, \`@git\`, \`@rule\`, and \`@terminal\` are case-insensitive, deduplicated, and every type now expands to real context; slash commands resolve aliases and unambiguous prefixes (\`/new\`, \`/compress\`, \`/comp\`).
- **Smarter Context Compaction**: Background summary precompute that survives across runs, template-conformance retry with a deterministic fallback, exchange-level transcript flattening, bounded summaries, Anthropic native compaction, and no empty summary marker on abort.
- **Smoother Local Streaming**: SSE token and command-output deltas are coalesced into ~40ms frames, local models get no prompt-prefill deadline, and a mid-generation idle window detects genuine stalls.
- **Gemini Tool-Call Fixes**: Object-shaped arguments, index-less chunks, duplicate or missing call ids, and thought signatures on non-streaming responses are normalized, so read tools execute and replay correctly.
- **Windows Store Updates**: Store-installed builds download updates in the background on launch and switch the in-app button to a restart action; migration prompts remain only for genuinely unpackaged installs, and Store builds create a Desktop shortcut on first launch that survives package updates.
- **Browser & Context Hardening**: Loopback retries with IPv4/IPv6 fallback, Chromium error-page recovery instead of \`about:blank\`, and removal of the hardcoded restricted loopback port list (only HermOS's own port stays blocked).

#### Downloads & Verification
Windows: install from the [Microsoft Store](https://apps.microsoft.com/detail/9NJXKNSS00WQ) - updates are delivered by the Store. macOS and Linux installers continue to be published here, with auto-update integrity covered by minisign signatures.`;
  }
  if (tag === "v1.1.8" || tag === "1.1.8") {
    return `### HermOS IDE ${tag}

Local-first desktop IDE with autonomous subagent execution, native OOXML editing, integrated browser control, and offline-ready plugins, skills, and MCP catalogs.

#### Highlights
- **In-App Microsoft Store Updates**: Store-installed Windows builds now trigger Microsoft Store package updates directly via \`Windows.Services.Store\` (\`StoreContext\` with owner-window binding), report real catalog outages instead of masking them as up-to-date, and fall back to the Store Downloads & updates page via \`ShellExecuteW\`.
- **Subagent Context Telemetry & Auto-Compaction**: Added live context-window rings, token/cache usage telemetry, and automatic history compaction to subagent workers; preserved full tool outputs verbatim while context headroom remains; and rendered compaction summaries cleanly while hiding internal background wake messages.
- **Browser Smooth Scrolling & Binary Streaming**: Switched live preview relay frames to zero-copy binary WebSocket packets with decode-complete ACKs, bypassed the serialized input chain for wheel/pointer bursts, and enabled per-frame wheel coalescing with lossless PNG visuals preserved.
- **Dev Server & Browser Preview Flow**: Added \`readyPattern\` early-return and automatic \`detectedUrls\` extraction to \`run_command\`, removed hardcoded \`localhost:5173\` quick links, and added loopback connection-refused retries in \`browser_open\`.
- **Browser Session & Target Resilience**: Added \`--do-not-de-elevate\` on Windows launches, filtered internal browser new-tab/chrome pages from CDP streaming and session sync, and restored the active session URL automatically if the browser relaunches.
- **Multiplexed Events Hub & Responsive Permission Prompts**: Unified the 5 background SSE channels into a single \`/api/events\` connection so HTTP/1.1 connection limits no longer stall permission approvals or background polling, shared approval/todo registries across route chunks via \`globalThis\`, and added in-flight loading state to permission actions.
- **Microsoft Store Listing**: Added desktop Store screenshots to automated Partner Center submissions.

#### Downloads & Verification
Windows: install from the [Microsoft Store](https://apps.microsoft.com/detail/9NJXKNSS00WQ) - updates are delivered by the Store. macOS and Linux installers continue to be published here, with auto-update integrity covered by minisign signatures.`;
  }
  if (tag === "v1.1.7" || tag === "1.1.7") {
    return `### HermOS IDE ${tag}

Local-first desktop IDE with autonomous subagent execution, native OOXML editing, integrated browser control, and offline-ready plugins, skills, and MCP catalogs.

#### Highlights
- **Chat Loading Fix**: Resolved the \`Stream request failed (500)\` error in Microsoft Store builds. The packaged server could reference Turbopack's hashed external module for TypeScript without shipping the alias, so agent routes failed before streaming started.
- **Hardened Desktop Packaging**: External module aliases are now materialized as real files instead of symlinks/junctions, and MSIX packaging refuses to ship a bundle whose server code references a missing module.
- **Store Updates**: Windows updates are delivered by the Microsoft Store. Close HermOS before installing an update so Windows can replace the running package without error \`0x80073D02\`.

#### Downloads & Verification
Windows: install from the [Microsoft Store](https://apps.microsoft.com/detail/9NJXKNSS00WQ) - updates are delivered by the Store. macOS and Linux installers continue to be published here, with auto-update integrity covered by minisign signatures.`;
  }
  if (tag === "v1.1.6" || tag === "1.1.6") {
    return `### HermOS IDE ${tag}

Local-first desktop IDE with autonomous subagent execution, native OOXML editing, integrated browser control, and offline-ready plugins, skills, and MCP catalogs.

#### Highlights
- **Plugins, Skills & MCP Upgrades**: Added Skills catalog/import/management APIs, offline bundled skill loading, Plugin & MCP registry catalogs, \`\${VAR}\` server env interpolation, and cached offline-resilient catalog panels.
- **Native Office OOXML & Offline Skill**: Upgraded DOCX/XLSX/PPTX editing with template & row cloning, cell merges, table-cell images, header/footer replacement, native XLSX charts, XLSX viewer UI, and the bundled \`office-documents\` skill.
- **Realtime Browser & Unified \`browser.use\`**: Consolidated browser actions into session-scoped \`browser.use\` approval, added HiDPI canvas streaming with a realtime visible agent cursor, and kept chat interactive during browser runs.
- **TypeScript LSP, Git & Workspace Dock**: Added LSP diagnostics/definitions/references/completions, interactive Git stage/commit/pull/push/discard actions, Dock Launcher, unified panel fullscreen toggle, and Media panel.
- **Local/Offline Mode & Leaner Agent Core**: Added Copilot device auth, keyless local endpoints, offline fallbacks, tighter scope-focused guidance, calibrated turn reasoning, and resilient subagent idle/error handling.
- **UI & Microsoft Store Pipeline**: Fixed \`ask_question\` scrolling and sticky Submit Answer actions, neutralized stop controls, and added automated Partner Center Store release notes and Azure env validation.
- **Browser Stability & Native Scrolling**: Bounded live-stream reconnects so a dropping socket can no longer respawn endlessly, removed the competing low/high-quality frame sources, coalesced wheel input for native-feel scrolling, selected the page matching your session URL instead of the browser's default homepage, and added a single safe retry for empty daemon responses.
- **Import & Document Hardening**: ZIP declared-size checks before inflation, a 5 MB skill upload cap, non-destructive failed skill re-imports, preserved skill enabled state on edit, resolved MCP \`\${VAR}\` env placeholders on agent/reconnect paths, and a cumulative Office media memory budget.

#### Verified end-to-end
Typecheck, ESLint, \`cargo check\`, 2731 tests (236 files), and the production standalone build + smoke checks are all green.

#### Downloads & Verification
Windows: install from the [Microsoft Store](https://apps.microsoft.com/detail/9NJXKNSS00WQ) — updates are delivered by the Store. macOS and Linux installers continue to be published here, with auto-update integrity covered by minisign signatures.`;
  }
  if (tag === "v1.1.5" || tag === "1.1.5") {
    return `### HermOS IDE ${tag}

Local-first desktop IDE with autonomous subagent execution, MCP support, and office document generation.

#### Highlights
- **Microsoft Store Distribution**: Windows is now distributed exclusively through the Microsoft Store — silently updated, signed by Microsoft, no SmartScreen warnings. Existing installer users are guided to the Store listing directly from the in-app update button, keeping their workspace data across the move.
- **Automated Store Publishing**: Release tags now submit the MSIX package to Partner Center automatically via the Store submission API (draft recreation, package upload, commit, and validation polling).
- **Conversation Auto-Naming Fix**: Models echoing the naming instructions (or their reasoning) no longer leak prompt text like "a short, high-level topic title…" into the sidebar; affected conversations self-repair on the next naming pass.
- **Chat Image Rendering**: Workspace images read by the agent (screenshots, diagrams, icons) render inline in the chat as bounded thumbnails with full-size view, served through the confined workspace file API.
- **Diff View Horizontal Scrolling**: Long diff lines scroll horizontally instead of wrapping, with a sticky line-number gutter that stays pinned during scroll.
- **Data Continuity Under Package Identity**: The MSIX manifest opts out of AppData virtualization so the Store build reads and writes the same data directory as previous installs.

#### Downloads & Verification
Windows: install from the [Microsoft Store](https://apps.microsoft.com/detail/9NJXKNSS00WQ) — updates are delivered by the Store. macOS and Linux installers continue to be published here, with auto-update integrity covered by minisign signatures.`;
  }
  if (tag === "v1.1.4" || tag === "1.1.4") {
    return `### HermOS IDE ${tag}

Local-first desktop IDE with autonomous subagent execution, MCP support, and office document generation.

#### Highlights
- **Office Studio Document Hub**: Fixed the blank black canvas bug when opening workspaces with documents by adding the Document Hub & Workspace Browser with interactive document cards and automatic active-document selection.
- **Per-Conversation Artifacts**: Scoped artifact panel state per conversation with containment validation and real on-disk metadata discovery.
- **Provider Enhancements**: Added OpenCode Go and keyless local model providers (Ollama, LM Studio); server-authoritative context window tracking on settings save.
- **Background Command Wake-Up**: Long-running background commands wake idle agents automatically on completion, stamping running tool cards by execution id.
- **Checkpoints & Undo**: Confinement-checked checkpoint restores inside artifact directories with innermost boundary protections.
- **Security Hardening**: Strict loopback port allowlist, fast-fail DNS error propagation, and path containment validation across workspace file APIs.

#### Downloads & Verification
Verify installers against SHA256SUMS. Auto-update integrity is covered by minisign signatures.`;
  }
  if (tag === "v1.1.3" || tag === "1.1.3") {
    return `### HermOS IDE ${tag}

Local-first desktop IDE with autonomous subagent execution and MCP support.

#### Highlights
- **Subagent Permissions**: Real-time permission event streaming, non-blocking prompts, and server-authoritative review windows for background workers.
- **Transcript Undo & Rollback**: Safe synchronization between transcript undo and background workers, pausing file operations during restore and rolling back orphaned subagents.
- **Background Command Wake-Up**: Long-running agent commands keep executing in the background while the agent answers; when a command finishes, its output is posted to the conversation and the idle agent is woken automatically, with the running tool card stamped to its final state by command exec id.
- **Honest Tool-Call Labels**: Background-running commands read as "Running…" with a live spinner, and failed commands can never be mislabeled as executed.
- **Lean Directory Listing & Search**: \`list_directory\` returns a flat, 300-entry-capped listing with truncation metadata; heavy build/cache directories (\`.next-build\`, \`coverage\`, \`node_modules\`, \`target\`, …) are capped in workspace trees and skipped by workspace grep and the file watcher, keeping large workspaces responsive.
- **Worker Execution Limits**: Scaled iteration ceiling to 300 cycles for long-running refactoring and autonomous loops.
- **Permission Write Serialization**: Concurrency-safe permission updates via per-user write queues and version validation.
- **Prompt Defense**: Tool-call parsing isolates model reasoning blocks from executable tool invocations.
- **Modernized About Tab**: Cleaned version metadata, removed hardcoded channel indicators, and streamlined external links.

#### Downloads & Verification
Verify installers against SHA256SUMS. Auto-update integrity is covered by minisign signatures.`;
  }
  if (tag === "v1.1.2" || tag === "1.1.2") {
    return `### HermOS IDE ${tag} — Updates That Actually Apply & Fluid Panel Resizing

100% Local-first architecture with zero remote telemetry. Autonomous subagent execution, MCP client, and browser preview.

#### ⚡ What's New in ${tag}
- **⚡ Jank-Free Panel Resizing**: Completely eliminated divider drag lag by removing root state re-renders, suppressing all CSS transitions and animations during active drag, isolating layout with CSS containment, and memoizing sidebar, chat, and panel components.
- **🛡️ WebView2 Cache Immunity**: Navigates the application window to version-tagged document URLs (\`/?v=X.Y.Z\`) and enforces \`Cache-Control: no-store\` so updates apply instantly without Chromium serving stale cached HTML or JavaScript bundles.
- **🧹 Clean Install & Uninstall**: NSIS pre-install purges obsolete static chunks from prior versions, and post-uninstall completely wipes the \`_up_\` bundle directory.
- **🔧 No More "Error Opening File for Writing"**: The installer refused to replace files while the app was running. Auto-update now verifies every locked file is free BEFORE the installer spawns — and the installer itself asks you to close the app (Retry/Cancel) instead of failing mid-copy.
- **🚪 Quit-First Guidance, No Reinstall Needed**: If files are still in use, you get the exact locked filenames plus a one-click Quit button. Close fully (all windows), retry — an uninstall was never required.
- **🔍 Lock Detection That Holds Up**: Pre-install probe covers the triple-suffixed sidecar binary, retries past transient antivirus/indexer holds, and tells apart real locks from disk-full errors. Orphaned sidecars are cleaned up; a second open window vetoes the kill so nothing dies silently.
- **🌍 Fully Translated**: Every new string in all 9 languages (English, Spanish, French, German, Chinese, Japanese, Arabic RTL, Russian, Portuguese).
- **✅ Verified End-to-End**: 1748 tests passed (102 files), typecheck clean, cargo check clean, production build green (Azure test gate).

#### 📦 Downloads & Verification
Verify installers against SHA256SUMS. Auto-update integrity is covered by minisign signatures. Download the installer for your platform below.`;
  }
  if (tag === "v1.1.1" || tag === "1.1.1") {
    return `### HermOS IDE ${tag} — Smarter Chat, Honest Agent & Full Arabic UX

100% Local-first architecture with zero remote telemetry. Autonomous subagent execution, MCP client, and browser preview.

#### ⚡ What's New in ${tag}
- **💬 Agent Turns That Collapse**: Completed runs fold into a "Worked for 3m 52s · 9 steps" row — the final answer stays visible, scrolling stays cheap (collapsed turns unmount).
- **🗺️ Message Navigator**: A dot rail on the chat edge jumps between your messages with hover previews.
- **🌳 Trees That Stay Vertical**: The agent is instructed to emit fenced tree blocks; the renderer rescues smeared blobs, unwraps misplaced fences, and preserves indentation end to end.
- **🌍 Agent Speaks Your Language**: Replies follow your prompt's language (Arabic, Russian, Chinese, Japanese, French, German, Spanish, Portuguese) with UI-language fallback — no more English-by-default.
- **🛡️ Reliability Fixes**: Parallel runs get titled (no more "New conversation" everywhere), Stop actually kills the server process, renames validate + offer Replace, deletes close their tabs, binary files can't be clobbered.
- **🌍 Fully Translated**: Every new string in all 9 languages (English, Spanish, French, German, Chinese, Japanese, Arabic RTL, Russian, Portuguese) — including the new Problems tab, turn headers, and navigator.
- **🔒 Release Integrity**: Every release now ships SHA256SUMS + sbom.json alongside the minisign signatures.
- **✅ Verified End-to-End**: typecheck clean, eslint clean, full test suite green, production build green (Azure test gate).

#### 📦 Downloads & Verification
Verify installers against SHA256SUMS. Auto-update integrity is covered by minisign signatures. Download the installer for your platform below.`;
  }
  if (tag === "v1.1.0" || tag === "1.1.0") {
    return `### HermOS IDE ${tag} — Instant Startup, Reliable Undo & BYOK Providers

100% Local-first architecture with zero remote telemetry. Autonomous subagent execution, MCP client, and browser preview.

#### ⚡ What's New in ${tag}
- **🚀 Instant Startup**: Window paints immediately with a splash while the backend boots in the background (cached port, no slow system sweeps, warmup after first paint).
- **🛠️ Cold-Boot Fix**: Stripped Windows verbatim-path prefixes from the spawned server path (Node's loader fatals on them), excluded CI droppings from the bundle, and the launcher now logs the exact bundle path on failure.
- **🔄 Update Reliability**: Fixed Windows \`_up\` folder-lock failures (sidecar runs outside the install dir, verified shutdown, retried installs) plus a persistent titlebar update button with progress — no more vanishing toasts.
- **↩️ Undo You Can Trust**: Undo failures, duplicates and silent partial restores fixed (truth-propagating restore, per-conversation lock, transcript tombstones); new Confirm Undo dialog lists every file with inverted +/− stats and the server re-verifies before applying.
- **🔌 Custom Providers (BYOK) End-to-End**: Add any OpenAI-compatible endpoint and it saves, lists models, and appears in the chat model picker; transient fetch failures can no longer wipe stored models.
- **🎨 Theme & Diff Polish**: Jank-free live color/font dragging (rAF preview + debounced persist), pro editor-style diffs with syntax colors, vertical tree rendering for agent output.
- **🌍 Fully Translated**: Every new string in all 9 languages (English, Spanish, French, German, Chinese, Japanese, Arabic RTL, Russian, Portuguese).
- **✅ Verified End-to-End**: typecheck clean, eslint clean, full test suite green, cargo check clean, production build green (Azure test gate).

#### 📦 Downloads & Verification
All installer binaries and signatures are signed with the HermOS Tauri release key. Download the installer for your platform below.`;
  }
  if (tag === "v1.0.9" || tag === "1.0.9") {
    return `### HermOS IDE ${tag} — Hardening, Performance Caps & Visual Polish

100% Local-first architecture with zero remote telemetry. Autonomous subagent execution, MCP client, and browser preview.

#### 🔒 What's New in ${tag}
- **🛡️ Workspace Confinement**: Strict workspace-name validation at creation, traversal-safe resolution for existing workspaces, safeUserId-scoped storage roots, and absolute-path rootDir checks.
- **🔐 API & SSRF Hardening**: Fail-closed loopback binding in production, anon-keyed rate limiting, dynamic SSRF policy evaluation, TTL-bounded reasoning memory, and UUID todo IDs with server-side caps.
- **⚡ Performance Caps**: Bounded transcripts with pagination, capped command output with backpressure-safe progress, 32-wide tree stat limiting, grep time/byte budgets, cached provider data, and visibility-aware background polling.
- **🎨 Visual & Accessibility**: Phone layout support, theme-token consistency, logical-property RTL, tree/minimap keyboard support, themed toasts, and light/dark crash screens with bounded retry.
- **🔌 Skills & Agent Freedom**: Fixed Skills panel data feed, script file creation unblocked, and unfiltered directory listings across tree, grep, glob, and list_directory.
- **✅ Verified End-to-End**: typecheck clean, eslint clean, 1617 tests passed (91 files), cargo check clean, production build green (Azure test gate).

#### 📦 Downloads & Verification
All installer binaries and signatures are signed with the HermOS Tauri release key. Download the installer for your platform below.`;
  }
  if (tag === "v1.0.8" || tag === "1.0.8") {
    return `### HermOS IDE ${tag} — Security Hardening & Agent Reliability

100% Local-first architecture with zero remote telemetry. Autonomous subagent execution, MCP client, and browser preview.

#### 🔒 What's New in ${tag}
- **🛡️ Provider Fetch SSRF Hardening**: Per-hop URL validation with redirect cap, cross-origin credential stripping, and safe method handling on redirects — applied to provider chat, model listing, title generation, inline edit, background refresh, and plugin API fetch paths.
- **🔐 Outside-Workspace Command Gate**: Explicit one-shot user approval with full audit trail; interactive terminal stays workspace-confined.
- **🤖 Agent Reliability**: Sequential tool execution, loop detection with bounded cost, symlink-aware path sandbox, and newest-first image budget with text-only fallback.
- **🌍 9-Language UI**: English, Spanish, French, German, Chinese, Japanese, Arabic (RTL), Russian, and Portuguese with lazy loading and translated settings.
- **🔌 Provider Updates**: OpenCode Zen Responses bridge, capability-driven vision detection, and honest connectivity checks.
- **✅ Verified End-to-End**: typecheck clean, eslint clean, 1623 tests passed (91 files), cargo check clean, production build green (Azure test gate).

#### 📦 Downloads & Verification
All installer binaries and signatures are signed with the HermOS Tauri release key. Download the installer for your platform below.`;
  }
  if (tag === "v1.0.7" || tag === "1.0.7") {
    return `### HermOS IDE ${tag} — Office Studio & Appearance Themes

100% Local-first architecture with zero remote telemetry. Autonomous subagent execution, MCP client, and browser preview.

#### 📊 What's New in ${tag}
- **📊 Native Office Studio (Kimi & GLM Studio)**: Generate executive \`.pptx\` decks, \`.docx\` documents, and styled \`.pdf\` reports right from chat — 8 slide layouts (title, bullets, cards, split, image-split, table, timeline, quote), 6 executive themes (Navy, Emerald, Charcoal, Crimson, Nordic, Cyber Midnight), KPI cards, callouts, metrics, and tables, with companion manifests and a dedicated Studio tab.
- **🤖 Slide-by-Slide Agent Workflow**: New agent tools — \`init_presentation\`, \`add_presentation_slide\`, \`update_presentation_slide\` — so the agent builds decks carefully one slide at a time with live Studio updates, backed by isomorphic layout resolvers and permission entries.
- **🎨 Appearance Theme & Color Customization**: Full theming system (hex validation, WCAG contrast, derived surfaces, presets) with a new Appearance section in Settings, applied app-wide via CSS variables and globalized accent tokens across chat, composer, panels, and workspace views.
- **✨ Office Studio Polish**: Eliminated topbar overlap, full table-data rendering, dynamic inspector, workspace-scoped background polling that never clobbers your selection, and correct document matching across restarts.
- **🌐 Browser Preview Hardening**: SSRF checks on every redirect hop, sandboxed CSP from a single source of truth, relative-URL rewriting (incl. \`srcset\` and inline styles), 5 MB response cap, and neutralized \`meta-refresh\` / attacker \`<base>\` vectors.
- **🛡️ Workspace Confinement Fixes**: Office image embedding resolves through \`safePath\` (workspace-relative images work, traversal/absolute-path reads blocked), generation respects custom from-folder workspace roots, and the document list is rate-limited with capped scans for steady polling performance.
- **💻 Windows Update Reliability**: Test code-signing is paused until the official open-source certificate lands (it was invalidating updater signatures), so Windows installers ship with pristine build signatures and in-app updates verify cleanly again.
- **⚡ Performance & Reliability**: Package-import optimization, batch cache eviction, cached workspace-root resolution, updater failure toasts (no more stuck spinners), and Dependabot lockstep hardening for SQLite/Tauri stability.
- **✅ Verified End-to-End**: typecheck clean, eslint clean, 1551 tests passed (90 files), 47 perf tests passed, production build green.

#### 📦 Downloads & Verification
All installer binaries and signatures are signed with the HermOS Tauri release key. Download the installer for your platform below.`;
  }
  if (tag === "v2.0.3" || tag === "2.0.3") {
    return `### HermOS IDE v2.0.3 — Desktop Computer Use, UI Automation Grounding & Live Integration Inspector

100% Local-first architecture with zero remote telemetry. Autonomous subagent execution, MCP client, native desktop control, and integrated browser tooling.

#### Highlights
- **Native Computer Use & UI Automation Grounding**: Added \`computer_observe\` and \`computer_action\` with Windows UI Automation element maps (\`elementId\`, role, name, bounds, focus, editable/scrollable flags — no \`ValuePattern\` reads so secrets never leak), \`focus_window\`, multi-monitor \`coordSpace: "frame"\` mapping, and persistent PowerShell Win32 bridge hardening (\`String.raw\` escaping, stderr drain, Esc-state drain, phase-safe pause/stop guards).
- **Floating Computer Bar & Off-Screen Approvals**: Top-right draggable always-on-top mini bar auto-opens when Computer Use is active and HermOS is minimized (auto-closes on restore), expands downward to render pending permission approvals (suppressing Always Allow on non-durable \`command.outside_workspace\`) and agent questions while minimized, and fixes voice-input duplication/stale-event races with Windows \`Win+H\` fallback guidance.
- **Unified Computer Use Control & NVIDIA NIM Stability**: Shared \`/api/computer\` session state between the Tauri UI and agent tool calls (implicit agent calls never override user Pause/Stop/Observe-only), extracted \`computer_observe\` screenshots cleanly without truncating metadata, and skipped inline desktop PNG payloads on NVIDIA NIM to avoid throttling/stalls.
- **Live MCP & Plugin Execution Inspector**: Added real-time Live activity tabs, manual MCP tool test endpoint (\`POST /api/mcp/servers/[id]/call\`) with proper MCP \`isError\` propagation, deterministic offline brand logos, rich content rendering (JSON, safe raster images, resources), circular-safe secret redaction in activity args, and dock-tab busy indicators.
- **Integrated Browser Element Picker**: Added an in-page CSP-safe element selector and comment overlay (\`POST /api/browser/picker\`) plus Snapshot View commenting that sends or drafts structured element context directly into chat (stripping \`<input value>\` and widening markdown fences safely).
- **AI Runtime, Security & Reliability**: Bounded provider header timeouts and fail-fast timeout handling across OpenAI-compatible/Anthropic paths, NVIDIA NIM diagnostics, canonical \`.secret_key\` validation before legacy \`.enc_key\` cleanup, SSRF \`options.family\` and self-port hardening, buffered live usage estimation, and tightened Tauri capability URL patterns.

#### Downloads & Verification
- **Windows (Signed · Recommended)**: [Microsoft Store](https://apps.microsoft.com/detail/9NJXKNSS00WQ) — updates are delivered by the Store.
- **Windows (Direct · Unsigned)**: NSIS \`.exe\` and MSI \`.msi\` installers below auto-update via GitHub Releases (SmartScreen warning expected; same app as the Store edition).
- **macOS & Linux**: Universal \`.dmg\` and \`.deb\` installers below with minisign auto-update signatures and \`SHA256SUMS\`.`;
  }
  if (tag === "v2.0.2" || tag === "2.0.2") {
    return `### HermOS IDE v2.0.2 — Isolated Multi-Channel Updates, Store Fix & Agentic Browser Polish

100% Local-first architecture with zero remote telemetry. Autonomous subagent execution, MCP client, and native browser control.

#### Highlights
- **Microsoft Store Update Fix**: Fixed the 401 instance-token bug on \`/api/version?source=msstore\` and added native \`Windows.Services.Store.StoreContext\` checking (\`check_msstore_update\`) so Store builds detect and apply updates reliably.
- **Strict MSIX / NSIS / MSI Isolation**: Added \`get_install_channel\` (checking MSIX identity and Tauri's patched \`bundle_type()\` first), per-install scoped sidecar PID/port files, \`$INSTDIR\`-scoped NSIS hooks, and removed automatic cross-edition uninstall sweeps.
- **Windows Direct Release Pipeline**: Re-enabled NSIS (\`.exe\`) and MSI (\`.msi\`) bundles in CI with isolated \`windows-x86_64-nsis\` and \`windows-x86_64-msi\` updater keys, atomic single-pass \`latest.json\` publishing (\`publish_manifest\`), and \`.msix\` excluded from GitHub Releases.
- **Website Decoupling**: Removed \`hermos-website/\` from Azure Pipelines and app version lockstep; website deploys independently via GitHub Pages.
- **OpenRouter OAuth PKCE Fix**: Accepted loopback host aliases (\`localhost\` / \`127.0.0.1\` / \`[::1]\`) on the same HTTP port while still rejecting mismatched hosts, schemes, and ports.
- **Agentic Browser & Stability**: Added native pane interaction locking (\`WS_DISABLED\`) and server-side 409 guards while an agent drives a tab, safer dev-server hints on \`browser_open\`, shell-free Prisma CLI spawning fallback, guarded \`events-hub\` lifecycle listeners, and refined update/titlebar/empty-state UI polish.

#### Downloads & Verification
- **Windows (Signed · Recommended)**: [Microsoft Store](https://apps.microsoft.com/detail/9NJXKNSS00WQ) — updates are delivered by the Store.
- **Windows (Direct · Unsigned)**: NSIS \`.exe\` and MSI \`.msi\` installers below auto-update via GitHub Releases (SmartScreen warning expected; same app as the Store edition).
- **macOS & Linux**: Universal \`.dmg\` and \`.deb\` installers below with minisign auto-update signatures and \`SHA256SUMS\`.`;
  }
  if (tag === "v2.0.1" || tag === "2.0.1") {
    return `### HermOS IDE v2.0.1 — Kilo & OpenRouter OAuth, Free Catalog, and Provider Sync Stability

100% Local-first architecture with zero remote telemetry. Autonomous subagent execution, MCP client, and browser preview.

#### 🚀 What's New in v2.0.1
- **Kilo Device-Flow Sign-In**: Connect a free Kilo account via device flow (no credit card) for kilo-auto/free and :free models. The poll secret stays server-side in a per-user flow store keyed by an opaque CSPRNG flowId; the browser only receives flowId, userCode, verificationUrl, and interval. Transient poll failures retry with bounded exponential backoff (capped at 60s) until expiry; terminal states are explicit expired/denied/error.
- **OpenRouter OAuth PKCE**: Sign in with OpenRouter via OAuth PKCE instead of pasting a key. Loopback network gate (bind/Host/remote-IP policy) enforces callback safety without requiring HERMOS_INSTANCE_TOKEN, since system-browser OAuth redirects cannot attach the instance-token header. PKCE failures after entering "exchanging" always transition to "error", clear the code verifier, and return a controlled error instead of hanging. Popup-blocker hint with a Reopen OpenRouter link when window.open() returns falsy.
- **Free Model Catalog**: Public free model lists for OpenRouter and Kilo now require explicit isFree === false to exclude a model, require every present pricing field to be zero, and allow text-only output modalities only. Provider fetches reject non-text outputs.
- **Provider Sync Race Fix**: Deferred app-store sync now refreshes provider keys after /api/providers?sync=1, discards stale responses after newer refresh/save/remove, and only auto-switches when the boot provider/model is untouched and no conversation is active. refreshProviders, saveProviderKey, and removeProviderKey all participate in generation invalidation.
- **Provider Model Persistence**: Concurrent per-model edits are preserved during model-fetch re-read/update; provider response bodies are capped at 5 MB; transient fetch failures use bounded backoff.
- **Local Provider Timeout Fix**: Chat and regenerate routes now pass the resolved baseUrl to isLocalProvider so user-configured local endpoints (custom Ollama, LM Studio) skip the 5-minute inactivity timeout instead of falling back to the static registry's non-local base URL.
- **Accessibility & Security**: aria-controls added to token-fallback and enterprise-domain toggles; verification URIs reject embedded credentials (user:pass@host); all Kilo/OpenRouter panel strings localized across 9 languages (en, es, fr, de, zh, ja, ar, ru, pt).

#### 📦 Downloads & Verification
All installer binaries and signatures are signed with the HermOS Tauri release key. Download the installer for your platform below.`;
  }
  return `### HermOS IDE ${tag} — Local-First AI Agent Desktop IDE

100% Local-first architecture with zero remote telemetry. Autonomous subagent execution, MCP client, and browser preview.

#### 🚀 What's New in ${tag}
See the commit history for this tag for detailed changes.

#### 📦 Downloads & Verification
All installer binaries and signatures are signed with the HermOS Tauri release key. Download the installer for your platform below.`;
}

function stripMarkdown(text) {
  return String(text || "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/^#{1,6}\s+.*$/gm, "")
    .trim();
}

/**
 * Convert a GitHub release markdown body into concise plain text compliant with
 * Microsoft Partner Center's `baseListing.releaseNotes` ("What's new") field (<= 1500 chars).
 */
export function formatStoreReleaseNotes(
  markdownBody,
  maxLength = MSSTORE_RELEASE_NOTES_MAX_CHARS,
) {
  const raw = String(markdownBody || "").replace(/\r\n/g, "\n").trim();
  if (!raw) return "";

  const lines = raw.split("\n");
  const picked = [];
  let inSection = false;
  let sawHighlightHeading = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^#{1,6}\s+/.test(trimmed)) {
      if (/downloads\s*&?\s*verification/i.test(trimmed)) {
        if (inSection) break;
        continue;
      }
      if (/highlights|what's new/i.test(trimmed)) {
        inSection = true;
        sawHighlightHeading = true;
        continue;
      }
      if (inSection) break;
      continue;
    }
    if (inSection) {
      picked.push(trimmed);
    }
  }

  const bodyLines = (sawHighlightHeading ? picked : lines)
    .map((l) => stripMarkdown(l))
    .filter((l, idx, arr) => l !== "" || (idx > 0 && arr[idx - 1] !== ""));

  const normalized = bodyLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (normalized.length <= maxLength) {
    return normalized;
  }

  const fitLines = [];
  let total = 0;
  for (const line of normalized.split("\n")) {
    const sep = fitLines.length > 0 ? 1 : 0;
    if (total + sep + line.length <= maxLength) {
      fitLines.push(line);
      total += sep + line.length;
    } else {
      break;
    }
  }
  if (fitLines.length > 0) {
    return fitLines.join("\n").trim();
  }

  return `${normalized.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

export function getStoreReleaseNotes(tag, maxLength = MSSTORE_RELEASE_NOTES_MAX_CHARS) {
  return formatStoreReleaseNotes(getReleaseBody(tag), maxLength);
}
