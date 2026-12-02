# Changelog

## 2.0.7 — 2026-12-02 (Security)

- **Local-only network access restored.** The background worker again fetches only `http://127.0.0.1` / `http://localhost` on ports `8787` (Nexus MCP gateway) and `18080` (Nexus Core). It checks that the message came from this extension, allows only GET and POST, and sends no cookies (`credentials: 'omit'`). The content script applies the same allowlist before any request, including its fallback paths, and the Server URL setting rejects other addresses.
- **Auto-execute is off by default.** Tool calls now show a **Run / Reject** card with the tool name, the MCP tool WebAgent will actually call (for example `nexus_run_script` for file, command and memory aliases), and the arguments. Nothing runs until you click **Run**. On upgrade, 2.0.7 switches auto-execute off once; turn it back on in the Settings Center if you want it.
- **`open_url` / `browser_open` no longer go through a shell.** The URL is parsed with `new URL()`, only `http` and `https` are accepted, and the system browser is started with an argument list and no shell (`rundll32 url.dll,FileProtocolHandler` on Windows, `open` on macOS, `xdg-open` on Linux). Other platforms get a clear error.
- **adb tap / swipe / text / key** run through `execFileSync('adb', [...])` without a local shell. Coordinates are coerced to integers, key codes must be letters, digits or `_`, and text is quoted for the device shell.
- **HTML injection fixes.** MCP tool names and descriptions, skill names and descriptions, memory keys and toast messages are now escaped or set as text. `setSafeHTML` now parses HTML in an inert document and removes scripts, frames, event-handler attributes and `javascript:` URLs before inserting it.
- **Skills panel** now loads skills through the MCP tools `localbridge_skill_list` and `localbridge_skill_get` (via `nexus_execute_action` on `/mcp`). The bridge has no REST `/skills` route, so the panel was always empty before. Load errors are now shown instead of an empty list.
- **Hidden memory writes are off by default.** The "Hide memory_set blocks in the chat" switch is now in the Settings Center and starts off. Docs now say that `memory_*` / `session_*` aliases run as a `nexus_run_script` Node script (needs script execution allowed in Nexus and Node 22.5+).
- **Removed** the unreachable popup (`popup.html`, `popup.js`, `popup.css`); the toolbar icon toggles the in-page panel as before. Settings messages from other extension pages now accept both `action` and `type` and both short and `webagent_*` keys.
- **Removed dead code**: the `knowledge_*` route to port 21888, the `nexus_skills` parser, the unused token handler, the `@connect *` userscript line and the `X-WebAgent-Protocol-Sig` header.
- **Smaller permission set**: dropped `activeTab`, `clipboardWrite`, the `duckduckgo.com/*` host permissions (the content script still matches the DuckDuckGo AI Chat pages) and `web_accessible_resources`.
- The version sent to Nexus now comes from `manifest.json`.
- The memory badge text is translated (English, Chinese, Japanese, German).
- Docs: USAGE.md rewritten to match the current panel; README token sentence removed (WebAgent sends no token); README badge and QQ link fixed. The release workflow now checks `content.js` too, against a host allowlist.
- **Checked:** `node --check` on `background.js` and `content.js`, and `manifest.json` parses. Tried by hand on DeepSeek: the Run / Reject card appears for a `command_run` call and the command runs after **Run**. Other sites, the Windows / macOS / Linux URL openers and adb were not tested.

## 2.0.6 — 2026-12-02 (Fixes)

A small fix release that brings WebAgent in line with Nexus v1.5.1 and v1.5.2.

- **Skills use the current tools.** The skills instructions WebAgent gives the AI told it to call `nexus_skills`, which Nexus does not provide. They now use `localbridge_skill_list`, `localbridge_skill_match` (with `query`) and `localbridge_skill_get` (with `skillId`), in all four languages.
- **Clearer connection status.** When Nexus is not reachable, the panel now says "Nexus (8787) not connected" instead of "WebAgent (18080/8787) Disconnected".
- **Tool count updated** from 332 to 330, matching the Nexus registry since 1.5.1.
- The userscript header description now describes connecting to local Nexus at `127.0.0.1:8787`.
- Supported sites are unchanged: DeepSeek, Google Gemini, Google AI Studio, Kimi, Qwen, Z.ai and Duck.ai.
- **Update**: 2.0.6 fetches any URL from the background worker and has auto-execute on by default. Use 2.0.7.

## 2.0.5 — 2026-12-01 (Security)

- **Settings no longer copied into the page.** Versions up to 2.0.4 copied the extension's saved settings (chrome.storage.local) into the AI site's own localStorage under `__gm_*` keys, and wrote new settings there too. The site's scripts could read them, including local paths such as the workspace and skills folders and the saved task handover state. Settings now stay in chrome.storage.local and in memory inside the extension.
- **Cleanup on upgrade**: on each supported site, 2.0.5 deletes any `__gm_*` keys that older versions left in that site's localStorage.
- The token field stays removed; WebAgent does not store a Nexus token.
- Supported sites are unchanged. After you upgrade, reload the extension and check that the site you use is still in the supported list.

## 2.0.4 — 2026-12-01 (Fixes for 2.0.3)

- **Popup version label**: the Chinese, Japanese and German popups showed v1.3.4. They now show the real version.
- **README**: removed a leftover copy of the old platform table that still listed ChatGPT, Doubao and Dola, and a stale note about hosts that are no longer in `manifest.json`.
- No change to supported sites or behavior. After you upgrade, check that the site you use is still in the supported list: DeepSeek, Google Gemini, Google AI Studio, Kimi, Qwen, Z.ai and Duck.ai.
- **Update**: 2.0.4 still copies settings into the page's localStorage. Use 2.0.5.

## 2.0.3 — 2026-12-01 (Supported sites)

- **Update**: the 2.0.3 package shipped a README with a leftover copy of the old platform table, and the Chinese, Japanese and German popups showed v1.3.4. It also copies settings into the page's localStorage. Use 2.0.5.
- **Supported sites are now**: DeepSeek, Google Gemini, Google AI Studio, Kimi, Qwen, Z.ai and Duck.ai.
- **ChatGPT removed from the extension.** ChatGPT now connects to Nexus directly through the MCP tunnel built into Nexus (Settings → AI Connections → ChatGPT & Tunnel). After you upgrade, the WebAgent pill no longer appears on chatgpt.com; set up the tunnel instead.
- **Removed unverified sites**: Doubao, Dola, Perplexity, Microsoft Copilot and Dangbei. The pill no longer appears on those sites.
- **Gemini**: turn Thinking mode off before use. Thinking mode is not supported yet and will be adapted in a future version.
- **If you upgrade from an older version**: reload the extension and confirm the site you use is still in the supported list above. Then open a chat there and check that the pill appears. If you used WebAgent on a removed site, it will no longer load there.

## 2.0.2 — 2026-12-01 (Privacy)

- **No remote requests**: removed the version check that called a remote server on install and whenever the popup opened. The extension now talks only to your local Nexus.
- **Smaller permission set**: dropped the host permission for that remote server.
- Works with Nexus v1.4.6, which rejects unauthenticated bridge requests from untrusted web pages; every site WebAgent supports is on its allowlist.

## 2.0.0 — 2026-11-21 (Major milestone)

- **All-new 3D skeuomorphic branding & visual upgrade**:
  - A brand-new 3D-style official WebAgent Hero logo and high-resolution app icons (16x16 / 48x48 / 128x128).
  - The main action drawer is radically simplified, removing unnecessary social clutter so the core features stay clear at a glance.
- **Settings center fully accordion-based (Accordion Layout)**:
  - New **Official blog tutorials & getting-started guide** dropdown card, with the author's round avatar and a direct link to the tutorials ([https://blog.ycu.de5.net/](https://blog.ycu.de5.net/)).
  - Section 1 "Language & local paths", Section 2 "Execution & rate-control strategy", and Section 3 "Extension tools & advanced options" all support independent expand/collapse with smooth animations.
- **Dedicated Nexus MCP and Nexus Skills Center panels, each independently collapsible**:
  - The main UI fully separates the dedicated MCP from the Skills library, with independent path binding, one-click trash clearing, vertically independent scrolling lists and per-item inline deletion.
- **Chrome extension zero-error & elastic self-healing engine**:
  - Thoroughly cleans code-block prefix debris on platforms such as DeepSeek and ChatGPT (e.g. `nexusCopyDownload`).
  - A four-level fault-tolerance engine automatically heals Windows single-backslash paths and nested PowerShell hashtable syntax, keeping the Chrome extension management panel 100% green and ready.
- **100% clean four-language internationalization (zero leakage)**:
  - Complete coverage of English, Simplified Chinese, Japanese and German. When the language is switched, all UI text, placeholders, toast messages and prompt protocols update dynamically, with no untranslated leftovers.
- **Official community & communication matrix fully connected**:
  - Official technical Telegram channel: [https://t.me/ysun_webai](https://t.me/ysun_webai)
  - Official QQ group: `1131916140` (one-click copy in the settings center)
  - Official blog tutorials: [https://blog.ycu.de5.net/](https://blog.ycu.de5.net/)
  - Official GitHub repository: [https://github.com/ysunyang4/webagent](https://github.com/ysunyang4/webagent)

## 1.3.4 — 2026-11-16

- Added web adapters for **Perplexity (perplexity.ai)**, **Microsoft Copilot (copilot.cloud.microsoft / copilot.microsoft.com)** and **Dangbei AI (ai.dangbei.com)**: dedicated themes, input boxes, send/stop button detection, reply parsing and new-conversation support.
- All three new platforms join the unified truncation-continuation / session-resume / parse-failure self-healing flow (AGENT_PLATFORMS).
- Completed the userscript header @match entries for Gemini / AI Studio / Z.ai, kept consistent with the extension manifest.
- Version bumped to **1.3.4**.

## 1.3.2 — 2026-11-15

- Added native web adapters and dedicated themes for the **Zhipu platforms (BigModel open-platform experience center, Zhipu Qingyan and the overseas Z.ai site `z.ai/chat`)**, supporting the GLM-5.3 experience center, chatglm.cn and z.ai.
- Added native **Google AI Studio (aistudio.google.com)** support: Chat Prompt / Freeform prompt input, the Run button and streaming-generation interruption detection.
- Versioning normalized at 1.3.2, with a full automated test suite for Zhipu and AI Studio — 140 tests in total, all passing.

## 1.3.12 — 2026-11-15

- Added an independent, persistent circuit-breaker switch, settable in both the extension popup and the page panel, on by default.
- Default consecutive-call budget raised from 4 rounds to 20; old 4-round configurations are raised to at least 20, and after the user saves in the popup the budget is 20 rounds.
- Turning the switch off releases an already-tripped state and disables the round, repeated-result and consecutive-failure breakers; Nexus permissions, history anti-replay, JSON validation and the independent automation switches remain in effect.
- Repeat protection now checks the arguments and returned results of completed calls, instead of blocking in-progress polling on identical arguments alone.
- Actual dispatches are counted per call; failures are neither missed nor double-counted, and cancelled or invalid calls do not count; the 5th consecutive failure fills back the real error and pauses further calls.
- Removed budget mis-resets caused by draft writes, uncommitted project buttons and Enter outside the input box; short user tasks can also reset the budget, and late completion of an old task cannot pollute a new one.
- Added 18 regression tests, 136 in total.

## 1.3.11 — 2026-11-15

### Added

- Gemini web adapter (gemini.google.com): Quill multi-line input, the send button, "Redo" on the latest reply and first responses in new sessions.
- Independent "auto-run tool calls" and "auto-send tool results" switches, persisted across sessions, both off by default on first use.
- Live project-permission queries in the extension popup, user-confirmed file/command permission settings, and management-token import.
- Diagnostics for page version, MCP connection, recent JSON parsing and auto-send status.

### Fixed

- Tool results are filled directly into the input box while preserving the existing draft; a lightweight corner confirmation replaces the large result popup.
- Fixed auto-send cancellation caused by inconsistent multi-line text read-back on Gemini; navigation, user edits or manual submission still cancel a pending send, preventing misfires and duplicates.
- Complete extraction of over-long MCP JSON, with targeted repair of string control characters, stray backslashes and structural trailing commas; invalid or truncated calls are never executed.
- Fixed missed first-conversation route migration and replay across historical replies and previous/next versions; a genuine new user task resets the scheduling step count.
- Completed MCP initialize, sessions, JSON/SSE ID matching, protocol negotiation, pagination and cleanup; failed write operations are not replayed.
- File read/write and command-execution permissions are distinguished and use live results, so command execution being off is never misreported as files being read-only.
- Fixed test-fixture code extraction broken by Windows CRLF checkouts, with LF/CRLF regression tests added.

### Security & behavior boundaries

- Management changes are accepted only from the extension action popup, saved projects and allowed permission enums; the web AI has no authority to elevate permissions.
- Tokens never enter web configuration, prompts or the clipboard; the Bridge Token is sent only to the configured local MCP origin.
- The local proxy is restricted to HTTP loopback addresses, allowed ports and exact health/MCP paths, and rejects redirects and credential-bearing URLs.
- Automatic rate-limit retries, automatic new-session switching and automatic continuation re-sends are disabled; auto-send has no Enter fallback or duplicate submission.
- Native command tools obey Nexus project permissions and approvals, and do not claim to provide OS-level isolation.

### Verification & upgrading

- 118 dependency-free tests; CI covers Windows/Linux × Node 22/24.
- Verified in a real Gemini conversation: project queries and long-file creation, with execution, automatic feedback sending and the confirmation loop closed.
- Load the complete extension directory; save drafts first, then reload the extension and refresh the AI page. Do not install content.js alone as a standalone userscript.
- Project ID/directory are empty by default; old automation choices are not reset by updates; personal configuration, tokens and test files are not shipped with releases.

[Back to README](README.md) · [Detailed Usage Guide](USAGE.md)
