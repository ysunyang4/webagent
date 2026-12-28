// CDP SSE execution sentinel.
//
// DOM scanning of assistant replies proved unreliable (hidden editors,
// truncated segments, prompt examples mistaken for tool calls). Instead
// a main-world fetch hook registered via CDP tees the assistant SSE
// stream, extracts ```nexus tool blocks after the stream ends (user
// prompt examples never appear in the assistant stream), executes them
// in the main process through the local Nexus bridge, and backfills
// the result into the page input after a short delay. Read-only tools
// (incl. computer_window_list/screenshot) are exempt from dedupe and
// the step breaker; side-effect tools are deduped and serialized.
// @ts-nocheck -- ported from the field-tested JS implementation.
import fs from 'node:fs';
import path from 'node:path';

export interface CdpExecutionDeps {
  callNexusTool: (tool: string, args: any, timeoutMs?: number) => Promise<any>;
  log: (stage: string, providerId: string, accountId: string, ms: number, extra?: string) => void;
  tmpDir: string;
  // Execution policy: CDP auto-execution must honour the same settings
  // as the WebAgent path -- autoExecute off means every tool asks first,
  // dangerous (side-effect) tools ask via the confirmExec card.
  getExecSettings: () => { autoExecute: boolean; confirmDangerous: boolean };
  confirmExec: (accountId: string, tool: string, argsSummary: string, reason: 'manual' | 'dangerous') => Promise<boolean>;
}
export function createCdpExecution(deps: CdpExecutionDeps) {
  const commonLog = deps.log;
  const cdpAttached = new Set(); // webContents.id
  const cdpSeenBlocks = new Set(); // accountId + hash
  const cdpStepCount = new Map(); // accountId -> {n, last}
  const cdpQueues = new Map(); // accountId -> promise chain (serialize exec+backfill)
  // Claude auto-reply too fast; wait 2s before backfilling
  // any execution result (incl. rewrite hints) so replies land 1-3s later,
  // not instantly. Backfill script additionally waits for generation end.
  const CDP_BACKFILL_DELAY_MS = 2000;
  // Block extraction (stall): extracted=47 with no cdp-block was
  // NOT a bare block -- 47 chars is exactly the fenced
  // ```nexus {"tool":"computer_window_list"}``` block. The page-level
  // `seen` set persisted across turns and swallowed the repeat, so no
  // execution/backfill and the model waited forever. Dedupe is now scoped
  // per SSE stream (one tap() call): duplicates within one response
  // (extracted + raw fallback) still collapse, repeats in later turns
  // re-emit; main-process canonical dedupe still guards side-effect
  // tools, read-only tools are exempt there. Bare `nexus\n{...}` (no
  // backticks, Claude drops them) and plain {"tool":...} are also
  // recognized via balanced-brace JSON extraction.
  const CDP_HOOK = [
    "(() => {",
    "  if (window.__nexusCdpHook) return 'already';",
    "  window.__nexusCdpHook = true;",
    "  const log = (t, d) => { try { console.log('__NEXUS_CDP__' + JSON.stringify({ t, d: d || '' })); } catch (e) {} };",
    "  log('hook', location.href);",
    "  function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0; return String(h); }",
    "  function emitBody(body, seen, out) {",
    "    body = String(body || '').trim(); if (!body) return;",
    "    try { const o = JSON.parse(body); if (!o || !o.tool) return; } catch (e) { return; }",
    "    const h = hash(body);",
    "    if (seen.has(h)) { log('block-dupe', body.slice(0, 80)); return; }",
    "    seen.add(h); out.n++; log('block', body);",
    "  }",
    "  function extractJson(text, start) {",
    "    let depth = 0, inStr = false, esc = false;",
    "    for (let i = start; i < text.length; i++) { const c = text[i], code = text.charCodeAt(i);",
    "      if (inStr) { if (esc) esc = false; else if (code === 92) esc = true; else if (code === 34) inStr = false; continue; }",
    "      if (code === 34) inStr = true;",
    "      else if (c === '{') depth++;",
    "      else if (c === '}') { depth--; if (depth === 0) return text.slice(start, i + 1); }",
    "    }",
    "    return '';",
    "  }",
    "  function emitBlocks(text, seen) {",
    "    const out = { n: 0 };",
    "    if (!text || text.indexOf('tool') < 0) return 0;",
    "    seen = seen || new Set();",
    "    const fence = /```nexus\\s*([\\s\\S]*?)```/g; let m;",
    "    while ((m = fence.exec(text))) emitBody(m[1], seen, out);",
    "    let idx = 0;",
    "    while ((idx = text.indexOf('nexus', idx)) >= 0) {",
    "      let j = idx + 5;",
    "      while (j < text.length && ' \\t\\r\\n:`'.indexOf(text[j]) >= 0) j++;",
    "      if (text[j] === '{') { const body = extractJson(text, j); if (body) { emitBody(body, seen, out); idx = j + body.length; continue; } }",
    "      idx += 5;",
    "    }",
    "    idx = 0;",
    "    while ((idx = text.indexOf('tool', idx)) >= 0) {",
    "      const brace = text.lastIndexOf('{', idx);",
    "      if (brace >= 0 && text.charCodeAt(idx - 1) === 34 && text.slice(brace + 1, idx - 1).trim() === '') { const body = extractJson(text, brace); if (body) emitBody(body, seen, out); }",
    "      idx += 4;",
    "    }",
    "    return out.n;",
    "  }",
    "  function collect(node, key, out) {",
    "    if (node && typeof node === 'object' && node.type === 'content_block_delta' && node.delta) { if (typeof node.delta.text === 'string') out.push(node.delta.text); return; }",
    "    if (node && typeof node === 'object' && (node.type === 'content_block_start' || node.type === 'message_start')) return;",
    "    if (typeof node === 'string') { if (key === 'content' || key === 'text' || key === 'v' || key === 'parts') out.push(node); return; }",
    "    if (Array.isArray(node)) { for (const x of node) collect(x, key, out); return; }",
    "    if (node && typeof node === 'object') { for (const k of Object.keys(node)) collect(node[k], k, out); }",
    "  }",
    "  async function tap(res, url) {",
    "    try {",
    "      const ct = (res.headers && res.headers.get('content-type')) || '';",
    "      if (ct.indexOf('text/event-stream') < 0 && !/\\/conversation(\\/|\\?|$)|completion/.test(url)) return;",
    "      log('fetch', url.slice(0, 120) + ' ct=' + ct);",
    "      const clone = res.clone();",
    "      if (!clone.body || !clone.body.getReader) { const txt = await clone.text(); emitBlocks(txt, new Set()); log('done', 'bytes=' + txt.length); return; }",
    "      const reader = clone.body.getReader(); const dec = new TextDecoder();",
    "      let raw = '', extracted = '', buf = '', sawDone = false;",
    "      for (;;) {",
    "        const r = await reader.read(); if (r.done) break;",
    "        const chunk = dec.decode(r.value, { stream: true }); raw += chunk; buf += chunk;",
    "        let idx;",
    "        while ((idx = buf.indexOf('\\n')) >= 0) {",
    "          const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);",
    "          if (line.indexOf('data:') === 0) {",
    "            const data = line.slice(5).trim();",
    "            if (data === '[DONE]') sawDone = true;",
    "            else if (data) { try { const out = []; collect(JSON.parse(data), '', out); extracted += out.join(''); } catch (e) {} }",
    "          }",
    "        }",
    "        if (sawDone) { try { await reader.cancel(); } catch (e) {} break; }",
    "      }",
    "      // Execute only after the SSE stream ends ([DONE] or close): emitting",
    "      // per-chunk fired execution/backfill while the assistant was still",
    "      // generating (first-second OPERATION_FAILED).",
    "      log('done', 'raw=' + raw.length + ' extracted=' + extracted.length + ' sawDone=' + sawDone);",
    "      const seen = new Set();",
    "      const emitted = emitBlocks(extracted, seen);",
    "      if (!emitted) emitBlocks(raw.replace(/\\\\n/g, '\\n').replace(/\\\\\"/g, '\"'), seen);",
    "    } catch (e) { log('tap-error', String(e && e.message || e).slice(0, 120)); }",
    "  }",
    "  const origFetch = window.fetch;",
    "  window.fetch = function () { const args = arguments; const url = String((args[0] && args[0].url) || args[0] || ''); try { const init = args[1] || {}; const body = typeof init.body === 'string' ? init.body : ''; const method = String(init.method || (args[0] && args[0].method) || 'GET').toUpperCase(); if (method === 'POST' && /(\\/backend-api\\/(f\\/)?conversation(\\?|$)|\\/chat_conversations\\/[^/]+\\/(retry_)?completion(\\?|$))/.test(url) && body && body.indexOf('[Nexus \u6267\u884c\u7ed3\u679c]') < 0) log('manual', url.slice(0, 80)); } catch (e) {} return origFetch.apply(this, args).then(res => { tap(res, url); return res; }); };",
    "  return 'installed';",
    "})()"
  ].join('\n');
  function cdpBackfillScript(text) {
    return `(() => new Promise(resolve => {
      const t = ${JSON.stringify(text)};
      // Wait until generation ends (stop button gone), max 30s, before
      // inserting+ sending the result; inserting mid-generation races the UI.
      const waitGen = (n) => new Promise(r => {
        const stop = document.querySelector("button[data-testid='stop-button'],button[aria-label*='Stop' i]");
        if (!stop || n <= 0) return r();
        setTimeout(() => waitGen(n - 1).then(r), 500);
      });
      waitGen(60).then(() => {
      const input = [...document.querySelectorAll('.ProseMirror')].find(e => e.getBoundingClientRect().height > 0)
        || document.querySelector('textarea#chat-input') || document.querySelector('textarea')
        || document.querySelector('div[contenteditable="true"]');
      if (!input) return resolve('no-input');
      input.focus();
      if (input.isContentEditable) {
        const sel = getSelection(), range = document.createRange();
        range.selectNodeContents(input); sel.removeAllRanges(); sel.addRange(range);
        document.execCommand('insertText', false, t);
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: t }));
      } else {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        if (setter) setter.call(input, t); else input.value = t;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
      setTimeout(() => {
        const btn = document.querySelector("button[data-testid='send-button']")
          || document.querySelector("button[aria-label*='Send' i]")
          || document.querySelector("button[type='submit']");
        if (btn && !btn.disabled) { btn.click(); resolve('sent-click'); }
        else { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); resolve('sent-enter'); }
      }, 400);
      });
    }))()`;
  }
  // Project resolution: never hardcode or prefer a drive-root project
  // (drive-c = the whole C: drive). Use the first enabled project that is
  // not a drive root; fall back to a drive root only when it is the
  // only thing the user authorized. No project -> null (caller reports).
  let cdpProjectIdCache = null;
  async function cdpResolveProjectId(account) {
    if (cdpProjectIdCache) return cdpProjectIdCache;
    try {
      const res = await deps.callNexusTool('localbridge_project_list', {}, 15000);
      const projects = ((res && (res.projects || res.items)) || []).filter(p => p && p.id && p.enabled !== false);
      const isDriveRoot = (p) => /^drive-[a-z]$/i.test(String(p.id)) || /^[a-zA-Z]:[\\/]?$/.test(String(p.path || p.root || ''));
      const pick = projects.find(p => !isDriveRoot(p)) || projects[0];
      if (pick) {
        cdpProjectIdCache = pick.id;
        commonLog('cdp-project', account.providerId, account.id, 0, 'projectId=' + pick.id + ' of ' + projects.length);
        return pick.id;
      }
      commonLog('cdp-project', account.providerId, account.id, 0, 'no enabled project');
    } catch (e) {
      commonLog('cdp-project', account.providerId, account.id, 0, 'err=' + String(e && e.message || e).slice(0, 120));
    }
    return null;
  }
  const CDP_OCR_PS = [
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    "Add-Type -AssemblyName System.Runtime.WindowsRuntime",
    "$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]",
    "$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]",
    "$null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType=WindowsRuntime]",
    "function Await($op, $type) {",
    "  $m = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1",
    "  $task = $m.MakeGenericMethod($type).Invoke($null, @($op))",
    "  $task.Wait()",
    "  $task.Result",
    "}",
    "$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($args[0])) ([Windows.Storage.StorageFile])",
    "$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])",
    "$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])",
    "$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])",
    "$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()",
    "if (-not $engine) { Write-Output 'OCR_ENGINE_NULL'; exit }",
    "$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])",
    "$result.Lines | ForEach-Object { $_.Text }",
  ].join('\n');
  async function cdpScreenshotEnrich(account, res) {
    const shotPath = res && (res.artifactPath || res.base64DataSavedPath || (res.screenshot && (res.screenshot.artifactPath || res.screenshot.base64DataSavedPath)) || (res.screen && res.screen.path));
    const out = { screenshot: res, note: 'image itself is not visible to you; use ocrLines + windows bounds, or computer_locate_ui with target text to get click coordinates' };
    try {
      const obs = await deps.callNexusTool('localbridge_computer_observe', {}, 30000);
      const slim = (w) => w && ({ title: w.title, process: w.processName, foreground: !!w.isForeground, bounds: w.bounds });
      out.activeWindow = slim(obs && obs.activeWindow);
      out.windows = ((obs && obs.windows) || []).filter(w => w && w.bounds && w.bounds.x > -1000 && w.bounds.width > 40).map(slim).slice(0, 12);
      out.screenSize = obs && obs.screenSize;
    } catch (e) { out.observeError = String(e && e.message || e).slice(0, 120); }
    if (shotPath) {
      try {
        const scriptPath = path.join(deps.tmpDir, 'nexbr-ocr.ps1');
        fs.writeFileSync(scriptPath, CDP_OCR_PS, 'utf8');
        const ocrText = await new Promise((resolve) => {
          require('node:child_process').execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, String(shotPath).replace(/\//g, '\\')], { timeout: 45000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => resolve(err ? '' : String(stdout || '')));
        });
        out.ocrLines = ocrText.split(/\r?\n/).map(x => x.trim()).filter(Boolean).slice(0, 80);
        commonLog('cdp-ocr', account.providerId, account.id, 0, 'lines=' + out.ocrLines.length + ' path=' + String(shotPath).slice(0, 80));
      } catch (e) { out.ocrError = String(e && e.message || e).slice(0, 120); }
    }
    let text = JSON.stringify(out);
    if (text.length > 3900 && out.ocrLines) { out.ocrLines = out.ocrLines.slice(0, 40); text = JSON.stringify(out); }
    return text.slice(0, 4000);
  }
  async function cdpHandleBlock(account, view, body) {
    let call;
    try { call = JSON.parse(body); } catch { commonLog('cdp-parse-fail', account.providerId, account.id, 0, body.slice(0, 120)); return; }
    const tool = call && call.tool;
    if (!tool || typeof tool !== 'string') return;
    // Canonical dedup: same call re-emitted with different whitespace/key
    // order (snapshot accumulation in extracted text) must execute once.
    const canon = (v) => Array.isArray(v) ? '[' + v.map(canon).join(',') + ']'
      : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}'
      : JSON.stringify(v);
    const key = account.id + ':' + canon(call);
    // Read-only tools are idempotent and legitimately repeated across
    // turns (Claude re-emitted computer_window_list after a manual send
    // and stalled 2026-12-25: dedupe swallowed it, no backfill, model
    // waited forever). Manual send already clears cdpSeenBlocks, but
    // the manual event can race the queued block; exempt read-only
    // tools from dedupe entirely so repeats always execute+backfill.
    const cleanToolEarly = tool.toLowerCase().replace(/^localbridge_|^nexus_/, '');
    const isReadOnly = ['file_list', 'file_read', 'directory_list'].includes(cleanToolEarly)
      || /^computer_(window_list|list_windows|status|screenshot|screen_snapshot|observe|locate_ui|display_list|app_list|clipboard_read|state_get|takeover_status|loop_check)$/.test(cleanToolEarly);
    if (!isReadOnly) {
      if (cdpSeenBlocks.has(key)) { commonLog('cdp-dedupe-skip', account.providerId, account.id, 0, 'tool=' + cleanToolEarly); return; }
      cdpSeenBlocks.add(key);
    }
    const args = call.arguments || call.args || Object.fromEntries(Object.entries(call).filter(([k]) => k !== 'tool'));
    // risk is a Nexus response field, never a request field; model-supplied
    // risk (SAFE/CAUTION) must not be forwarded (RPC_INVALID_RESPONSE).
    delete args.risk;
    // Normalize to localbridge_* schema: project-scoped tools require
    // projectId, command_run also requires kind (shell-command).
    const cleanTool = tool.toLowerCase().replace(/^localbridge_|^nexus_/, '');
    // Auto-execute allowlist: only real side-effect tools run via CDP.
    // Protocol examples in the prompt (memory_set/discover_tools/file_read/
    // file_list/...) are echoed by the model and must never execute/backfill.
    // Computer Use tools (localbridge_computer_* in Nexus bridge, e.g.
    // computer_status/screen_snapshot/mouse_click/keyboard_type/window_list/
    // observe/locate_ui/app_launch/clipboard_read): desktop control enabled
    // control 2026-12-25, allow the whole computer_* family plus bare
    // computer/computer_use (action arg mapped below).
    const isComputer = /^computer(_|$)/.test(cleanTool) || cleanTool === 'computer_use';
    if (!isComputer && !['command_run', 'file_write', 'file_create', 'file_list', 'file_read', 'directory_list'].includes(cleanTool)) {
      commonLog('cdp-skip', account.providerId, account.id, 0, 'tool=' + cleanTool + ' not in auto-execute allowlist');
      return;
    }
    // Example blacklist: ONLY verbatim protocol examples echoed by model
    // (Start-Process cmd.exe popped cmd windows 2026-12-25). Generic
    // nexbr-workspace/test.txt matches stalled real requests with no
    // backfill (Claude file_list ~/nexbr-workspace cc.txt):
    // a real file_list must execute and backfill so the model proceeds.
    const isExample = (cleanTool === 'command_run' && String(args.command || '').trim() === 'Start-Process cmd.exe')
      || /pref_code_style|pref_tech_stack/.test(body)
      || (cleanTool === 'file_read' && String(args.path || '') === '~/nexbr-workspace/test.txt');
    if (isExample) {
      commonLog('cdp-skip-example', account.providerId, account.id, 0, 'tool=' + cleanTool + ' example payload');
      return;
    }
    // Confirmation gate (same policy as WebAgent injection): with
    // autoExecute off nothing runs without the confirm card; with it on,
    // side-effect tools (command_run / file_write / computer_* actions)
    // still go through confirmExec when confirmDangerous is enabled.
    // Read-only tools run directly only in auto mode.
    {
      const settings = deps.getExecSettings();
      // Clipboard and screen captures are read-only but send private
      // content to the AI site, so they confirm like side-effect tools.
      const isPrivacyRead = /^computer_(clipboard_read|screenshot|screen_snapshot)$/.test(cleanTool)
        || (cleanTool === 'computer' || cleanTool === 'computer_use') && /^(clipboard_read|screenshot|screen_snapshot)$/.test(String(args.action || args.command || '').toLowerCase().replace(/[\s-]+/g, '_'));
      const reason = !settings.autoExecute ? 'manual' : ((!isReadOnly || isPrivacyRead) ? 'dangerous' : null);
      if (reason) {
        const approved = await deps.confirmExec(account.id, tool, JSON.stringify(args).slice(0, 400), reason);
        if (!approved) {
          commonLog('cdp-confirm-rejected', account.providerId, account.id, 0, 'tool=' + cleanTool + ' reason=' + reason);
          const hint = '[Nexus 执行结果] tool=' + tool + '\n' + JSON.stringify({ code: 'CONFIRM_REJECTED', reason, hint: 'The user did not approve this tool call in Nexbr. Do not retry it; explain or ask instead.' });
          await new Promise(r => setTimeout(r, CDP_BACKFILL_DELAY_MS));
          try { await view.webContents.executeJavaScript(cdpBackfillScript(hint)); } catch {}
          return;
        }
        commonLog('cdp-confirm-approved', account.providerId, account.id, 0, 'tool=' + cleanTool + ' reason=' + reason);
      }
    }
    // Breaker counts only real side-effect tools; protocol examples
    // (memory_set/discover/file_list in the prompt) must not burn steps.
    const counted = !isReadOnly && /^(command_run|exec|file_.*|directory_list|computer.*)$/.test(cleanTool);
    const now = Date.now();
    const steps = cdpStepCount.get(account.id) || { n: 0, last: 0 };
    if (now - steps.last > 300000) steps.n = 0;
    if (counted) { steps.n++; steps.last = now; cdpStepCount.set(account.id, steps); }
    if (counted && steps.n > 100) { commonLog('cdp-breaker', account.providerId, account.id, 0, 'steps=' + steps.n + ' tool=' + cleanTool); return; }
    const projectScoped = ['command_run', 'exec', 'file_read', 'file_write', 'file_create', 'file_delete', 'file_move', 'file_list', 'directory_list', 'git_status', 'git_commit', 'git_branch_list', 'git_diff', 'git_log'];
    if (projectScoped.includes(cleanTool) && !args.projectId) {
      args.projectId = await cdpResolveProjectId(account);
      if (!args.projectId) {
        const hint = '[Nexus 执行结果] tool=' + tool + '\n' + JSON.stringify({ code: 'NO_PROJECT', hint: 'No authorized project folder in Nexus. Ask the user to authorize one in Nexus Control Center > Projects.' });
        await new Promise(r => setTimeout(r, CDP_BACKFILL_DELAY_MS));
        try { await view.webContents.executeJavaScript(cdpBackfillScript(hint)); } catch {}
        return;
      }
    }
    let execTool = tool;
    // computerAction must be declared BEFORE the isComputer branch assigns
    // it: the OCR-enrich build declared it after (let, TDZ), so every
    // computer_* block threw ReferenceError, swallowed by the queue catch,
    // and nothing executed/backfilled (regression 21:28).
    let computerAction = '';
    if (isComputer) {
      // Canonical Nexus name is localbridge_computer_<action>; models may
      // emit computer_<action>, nexus_computer_<action>, or bare
      // computer/computer_use with an action field.
      let action = cleanTool.replace(/^computer_?/, '');
      if (!action || action === 'use') action = String(args.action || args.command || 'status').toLowerCase().replace(/[\s-]+/g, '_');
      delete args.action;
      computerAction = action;
      execTool = 'localbridge_computer_' + action;
      commonLog('cdp-computer', account.providerId, account.id, 0, execTool);
    }
    let note = '';
    if (cleanTool === 'command_run' || cleanTool === 'exec') {
      if (!args.command && args.cmd) args.command = args.cmd;
      if (!args.kind) args.kind = 'shell-command';
      // The command is forwarded to Nexus exactly as emitted: no
      // rewriting to dodge its risk classification (no statement
      // splitting/merging, variable inlining, or shell re-wrapping).
      // Nexus classifies and, when needed, asks for approval itself.
    }
    // Canonical file tool mapping: file_write needs expectedHash (existing
    // file only); creation must go through file_create. Drive-absolute paths
    // are rejected below; paths stay relative to the resolved project.
    if (cleanTool === 'file_list' || cleanTool === 'directory_list') execTool = 'localbridge_directory_list';
    if (cleanTool === 'file_read') execTool = 'localbridge_file_read';
    if (cleanTool === 'file_create' || cleanTool === 'file_write') {
      if (typeof args.content !== 'string') args.content = args.content == null ? '' : String(args.content);
      // ~/absolute paths are rejected below (authorized-folder boundary);
      // relative paths stay inside the project workspace.
      execTool = args.expectedHash ? 'localbridge_file_write' : 'localbridge_file_create';
    }
    if (['file_list', 'directory_list', 'file_read', 'file_create', 'file_write'].includes(cleanTool) && typeof args.path === 'string' && /^(~([\\/]|$)|[a-zA-Z]:[\\/])/.test(args.path)) {
      // ~/absolute paths are NOT translated into a PowerShell command_run:
      // that would bypass the authorized-folder boundary of the
      // project-scoped file tools. Reject and tell the model to use a
      // path relative to the authorized workspace instead.
      commonLog('cdp-path-rejected', account.providerId, account.id, 0, cleanTool + ' ' + args.path.slice(0, 80));
      const hint = '[Nexus 执行结果] tool=' + tool + '\n' + JSON.stringify({ code: 'PATH_OUTSIDE_WORKSPACE', path: args.path, hint: 'File tools only access the authorized workspace folder. Retry with a path relative to that folder (no ~ or drive-absolute paths).' });
      await new Promise(r => setTimeout(r, CDP_BACKFILL_DELAY_MS));
      try { await view.webContents.executeJavaScript(cdpBackfillScript(hint)); } catch {}
      return;
    }
    commonLog('cdp-exec', account.providerId, account.id, 0, execTool + ' step=' + (counted ? steps.n : '-') + ' projectId=' + (args.projectId || '-') + ' kind=' + (args.kind || '-') + ' cmd=' + String(args.command || '').slice(0, 60));
    let resultText;
    // One Nexus call with file_create-existing fallback + approval polling.
    const cdpCallOnce = async (toolName, callArgs) => {
      let res;
      try {
        res = await deps.callNexusTool(toolName, callArgs, 60000);
      } catch (e1) {
        if (toolName === 'localbridge_file_create' && /exist/i.test(String(e1 && e1.message || e1))) {
          const cur = await deps.callNexusTool('localbridge_file_read', { projectId: callArgs.projectId, path: callArgs.path }, 30000);
          const hash = cur && (cur.contentHash || cur.hash || cur.newHash);
          if (!hash) throw e1;
          res = await deps.callNexusTool('localbridge_file_write', { ...callArgs, expectedHash: hash }, 60000);
        } else throw e1;
      }
      let text = JSON.stringify(res).slice(0, 4000);
      const approvalId = (text.match(/approval_[0-9a-f-]{36}/i) || [])[0];
      if (approvalId && /approval/i.test(text)) {
        commonLog('cdp-approval', account.providerId, account.id, 0, approvalId + ' pending, polling');
        let status = 'pending';
        for (let i = 0; i < 36 && status === 'pending'; i++) {
          await new Promise(r => setTimeout(r, 3000));
          try {
            const st = await deps.callNexusTool('localbridge_approval_status', { approvalId }, 15000);
            status = String((st && (st.status || st.state)) || JSON.stringify(st)).toLowerCase().includes('approved') ? 'approved'
              : /denied|expired|consumed/.test(JSON.stringify(st).toLowerCase()) ? 'denied' : 'pending';
          } catch { /* keep polling */ }
        }
        commonLog('cdp-approval', account.providerId, account.id, 0, approvalId + ' status=' + status);
        if (status === 'approved') {
          res = await deps.callNexusTool(toolName, { ...callArgs, approvalId }, 60000);
          text = JSON.stringify(res).slice(0, 4000);
        } else {
          text = '[waiting approval] Command needs approval in Nexus Desktop (approvalId=' + approvalId + ', status=' + status + '). Approve there, then ask again. Original: ' + text.slice(0, 500);
        }
      }
      return { res, text };
    };
    try {
      const { res, text } = await cdpCallOnce(execTool, args);
      resultText = text;
      if (isComputer && ['screenshot', 'screen_snapshot'].includes(computerAction)) {
        resultText = await cdpScreenshotEnrich(account, res);
      }
      resultText = note + resultText;
      commonLog('cdp-exec-ok', account.providerId, account.id, 0, execTool + ' chars=' + resultText.length);
    } catch (e) {
      resultText = note + 'ERROR: ' + String(e && e.message || e).slice(0, 500);
      commonLog('cdp-exec-err', account.providerId, account.id, 0, execTool + ' ' + resultText.slice(0, 120));
    }
    // Backfill script itself waits for generation to end (stop button gone).
    // Delay 2s first (auto-reply too fast, want 1-3s).
    commonLog('cdp-backfill-delay', account.providerId, account.id, 0, 'ms=' + CDP_BACKFILL_DELAY_MS);
    await new Promise(r => setTimeout(r, CDP_BACKFILL_DELAY_MS));
    try {
      const how = await view.webContents.executeJavaScript(cdpBackfillScript('[Nexus 执行结果] tool=' + tool + '\n' + resultText));
      commonLog('cdp-backfill', account.providerId, account.id, 0, String(how));
    } catch (e) {
      commonLog('cdp-backfill-err', account.providerId, account.id, 0, String(e && e.message || e).slice(0, 120));
    }
  }
  function cdpSentinelAttach(account, view) {
    if (account.providerId === 'common') return;
    const wc = view.webContents;
    if (cdpAttached.has(wc.id)) return;
    cdpAttached.add(wc.id);
    wc.on('console-message', (_e, _level, message) => {
      if (typeof message !== 'string' || !message.startsWith('__NEXUS_CDP__')) return;
      let p; try { p = JSON.parse(message.slice(13)); } catch { return; }
      if (p.t === 'block') { commonLog('cdp-block', account.providerId, account.id, 0, String(p.d).slice(0, 160)); const prev = cdpQueues.get(account.id) || Promise.resolve(); cdpQueues.set(account.id, prev.then(() => cdpHandleBlock(account, view, String(p.d))).catch((e) => commonLog('cdp-handle-err', account.providerId, account.id, 0, String(e && e.stack || e).slice(0, 300)))); }
      else if (p.t === 'manual') { cdpStepCount.delete(account.id); for (const k of [...cdpSeenBlocks]) if (k.startsWith(account.id + ':')) cdpSeenBlocks.delete(k); commonLog('cdp-manual-reset', account.providerId, account.id, 0, String(p.d || '').slice(0, 80)); }
      else commonLog('cdp-' + p.t, account.providerId, account.id, 0, String(p.d || '').slice(0, 160));
    });
    const attach = () => {
      try {
        if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
        void wc.debugger.sendCommand('Page.enable').catch(() => {});
        void wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: CDP_HOOK })
          .then(() => commonLog('cdp-attach', account.providerId, account.id, 0, 'ok'))
          .catch(e => commonLog('cdp-attach', account.providerId, account.id, 0, 'err=' + String(e && e.message || e).slice(0, 120)));
      } catch (e) {
        commonLog('cdp-attach', account.providerId, account.id, 0, 'err=' + String(e && e.message || e).slice(0, 120));
      }
    };
    wc.debugger.on('detach', (_e, reason) => { commonLog('cdp-detach', account.providerId, account.id, 0, String(reason || '')); setTimeout(attach, 1000); });
    attach();
    // Fallback for the already-loading first document / SPA: inject hook
    // directly on dom-ready (guarded, idempotent).
    wc.on('dom-ready', () => { void wc.executeJavaScript(CDP_HOOK).catch(() => {}); });
  }
  return { attach: cdpSentinelAttach };
}
