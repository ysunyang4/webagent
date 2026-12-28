import { app, BrowserWindow, Menu, Notification, WebContentsView, clipboard, dialog, ipcMain, nativeTheme, net, session, shell, type WebContents } from 'electron';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ADDABLE_PROVIDERS, DEFAULT_PROVIDERS, makeCustomProvider } from './providers';
import { startBridgeServer } from './bridgeServer';
import { injectWebAgent, isWebAgentTarget } from './webagent';
import { callNexusTool, nexusHealth, nexusListMemories, nexusUpsertMemory } from './nexusClient';
import { injectPromptFor } from './promptText';
import { NativeChromeHost } from './chromeHost';
import { COMMON_HTML, createCommonLayer } from './commonLayer';
import { createCdpExecution } from './cdpExecution';
import type {
  AccountSlot,
  BridgeStatus,
  ExecStatus,
  LiteSettings,
  LiteSnapshot,
  PromptTemplate,
  ProviderConfig,
  SlotRuntimeState,
  WebViewBounds,
  WindowBoundsState
} from '../src/types';
import { DEFAULT_SHORTCUTS } from '../src/types';

const VERSION = app.getVersion(); // single source: package.json, never hardcode

// --- i18n: system locale by default (zh* -> Chinese, else English), Settings can override.
export function resolvedLang(): 'zh' | 'en' {
  let setting = 'system';
  try { setting = state?.settings?.language || 'system'; } catch { /* state not loaded yet */ }
  if (setting === 'zh-CN') return 'zh';
  if (setting && setting !== 'system') return 'en';
  const env = process.env.NEXBR_LANG || process.env.LC_ALL || process.env.LANG || '';
  if (env) return /^zh/i.test(env) ? 'zh' : 'en';
  try { return /^zh/i.test(app.getLocale() || '') ? 'zh' : 'en'; } catch { return 'en'; }
}
const MAIN_EN: Record<string, string> = {"真 Chrome 模式下 WebAgent 注入不生效，命令不会执行；点地球切回内置浏览器": "WebAgent injection does not run in real Chrome mode; commands will not execute. Click the globe to switch back to the built-in browser", "主号": "Main", "备用号": "Backup", "未知平台": "Unknown platform", "源槽位不存在": "Source slot does not exist", "没有当前槽位": "No current slot", "提示词注入已关闭，去设置里开启": "Prompt injection is off; enable it in Settings", "真 Chrome 模式下无法注入，请切回内置浏览器": "Cannot inject in real-Chrome mode; switch back to the built-in browser", "协议已在本对话注入，未重复发送": "Protocol already injected in this chat; not sent again", "提示词已发送": "Prompt sent", "发送失败": "Send failed", "WebAgent 已开启": "WebAgent on", "WebAgent 已关闭（刷新网页后完全停用）": "WebAgent off (fully disabled after page reload)", "Nexbr 危险操作待确认": "Nexbr: dangerous action pending", "Nexbr 执行完成": "Nexbr: execution finished", "Nexbr 槽位崩溃": "Nexbr slot crashed", "已拒绝危险操作": "Dangerous action rejected", "确认超时已拒绝": "Confirmation timed out; rejected", "页面无响应": "Page not responding", "页面崩溃，正在自动重载": "Page crashed; auto-reloading", "默认模板": "Default template", "真 Chrome 嵌入失败：{0}": "Real Chrome embed failed: {0}", "未知原因": "unknown error", "账号 {0}": "Account {0}", "槽位": "Slot", "页面连续崩溃 {0} 次，已停止自动重载": "Page crashed {0} times in a row; auto-reload stopped", "{0}: repeated crashes, auto-reload stopped ({1})": "{0}: repeated crashes, auto-reload stopped ({1})", "页面崩溃({0})": "Page crashed ({0})", "加载失败({0} {1})": "Load failed ({0} {1})", "执行完成：{0}（{1}）": "Finished: {0} ({1})", "执行失败：{0}（{1}）": "Failed: {0} ({1})", "未找到输入框": "Input box not found", "填入后校验不到文本": "Text not verified after filling", "已填入但发送未确认（输入框未清空）": "Filled but send not confirmed (input not cleared)", "真 Chrome 已嵌入，Google 登录用这个": "Real Chrome embedded; use it for Google sign-in", "已切回内置浏览器": "Switched back to the built-in browser", "{0} 副本": "{0} copy", "自定义": "Custom", "提示词注入已关闭": "Prompt injection is off", "提示词注入失败（{0}）": "Prompt injection failed ({0})", "危险操作待确认：{0}": "Dangerous action pending: {0}", "已拒绝": "Rejected", "未命名模板": "Untitled template"};
function mt(zh: string, ...args: unknown[]): string {
  let out = resolvedLang() === 'en' ? (MAIN_EN[zh] ?? zh) : zh;
  let i = 0;
  out = out.replace(/\$\{[^}]*\}/g, () => String(args[i++] ?? ''));
  out = out.replace(/\{(\d+)\}/g, (_m, n) => String(args[Number(n)] ?? ''));
  return out;
}


// Google-login approach ported from Nex: strip Electron/app tokens from the
// UA on every partition + popup so accounts.google.com does not reject the
// embedded browser as insecure. (Nex additionally hosts Gemini in a real
// Chrome window; Nexbr keeps Gemini embedded so WebAgent injection and
// prompt injection keep working in the same slot.)
function getCleanChromeUA(rawUa: string): string {
  return rawUa
    .replace(/\s*Electron\/[^\s]+/gi, '')
    .replace(/\s*nexbr\/[^\s]+/gi, '')
    .replace(/\s*nexus-workbench\/[^\s]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
const configuredPartitions = new Set<string>();
function configurePartitionSession(partition: string): void {
  if (configuredPartitions.has(partition)) return;
  configuredPartitions.add(partition);
  const ses = session.fromPartition(partition);
  ses.setUserAgent(getCleanChromeUA(ses.getUserAgent()));
}
const BRIDGE_PORT = Number(process.env.NEXLITE_BRIDGE_PORT || 47890);

app.setName('Nexbr');
if (process.env.NEXLITE_USER_DATA) {
  app.setPath('userData', process.env.NEXLITE_USER_DATA);
} else {
  // Renamed from Nex Lite: keep the existing userData folder so logins,
  // partitions and state survive the rename to Nexbr.
  app.setPath('userData', path.join(app.getPath('appData'), 'Nex Lite'));
}

interface PersistedState {
  providers: ProviderConfig[];
  accounts: AccountSlot[];
  activeProviderId: string;
  activeAccountId: string | null;
  settings: LiteSettings;
  windowState?: WindowBoundsState | null;
}

const DEFAULT_TEMPLATE_ID = 'default';

function sanitizeTemplates(list: unknown): PromptTemplate[] {
  const out: PromptTemplate[] = [
    { id: DEFAULT_TEMPLATE_ID, name: mt('默认模板'), content: injectPromptFor('zh'), isDefault: true }
  ];
  if (Array.isArray(list)) {
    for (const t of list as any[]) {
      if (!t || typeof t !== 'object') continue;
      const id = String(t.id || '').trim();
      if (!id || id === DEFAULT_TEMPLATE_ID) continue;
      if (out.some((x) => x.id === id)) continue;
      const name = String(t.name || mt('未命名模板')).trim().slice(0, 30) || mt('未命名模板');
      const content = String(t.content || '').slice(0, 20000);
      out.push({ id, name, content });
      if (out.length >= 20) break;
    }
  }
  return out;
}

const DEFAULT_SETTINGS: LiteSettings = {
  theme: 'dark',
  promptTemplates: [],
  webagentEnabled: true,
  autoExecute: true,
  workspaceDir: '',
  maxSteps: 4,
  confirmDangerous: true,
  promptInjectEnabled: true,
  sidebarCollapsed: false,
  rightPanelOpen: true,
  slotListMode: 'list',
  foldProcess: true,
  autoRetry: true,
  reviewSafeMode: true,
  silentMemory: false,
  desensitization: true,
  sendDelay: 1,
  protocolReminder: true,
  defaultRealBrowser: false,
  exclusiveMcpPath: '',
  skillsPath: '',
  language: 'system',
  shortcuts: { ...DEFAULT_SHORTCUTS }
};

let mainWindow: BrowserWindow | null = null;
let bridgeServer: http.Server | null = null;
let state: PersistedState;
let bounds: WebViewBounds = { x: 220, y: 84, width: 1000, height: 700 };
let viewVisible = true;
let nexusOnline = false;
let coreOnline = false;
let execHistory: ExecStatus[] = [];
let execCards: import('../src/types').ExecCard[] = [];
function upsertExecCard(card: Partial<import('../src/types').ExecCard> & { id: string }): void {
  const i = execCards.findIndex((c) => c.id === card.id);
  const now = Date.now();
  if (i >= 0) execCards[i] = { ...execCards[i], ...card, updatedAt: now };
  else execCards = [{ accountId: null, tool: '', argsSummary: '', state: 'running', resultSummary: '', at: now, updatedAt: now, ...card } as import('../src/types').ExecCard, ...execCards].slice(0, 20);
  try { broadcast(); } catch { /* window not ready yet */ }
}
function updateLatestExecCard(accountId: string | null, tool: string, patchCard: Partial<import('../src/types').ExecCard>): void {
  const c = execCards.find((x) => x.accountId === accountId && x.tool === tool && (x.state === 'running' || x.state === 'confirm'));
  if (c) upsertExecCard({ id: c.id, ...patchCard });
  else upsertExecCard({ id: `exec_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, accountId, tool, ...patchCard });
}
let chromeEmbeddedId: string | null = null;
// Per-slot manual override of the defaultRealBrowser setting (session only).
const chromeModeOverride = new Map<string, boolean>();
function isInjectionProvider(accountId: string): boolean {
  const account = state.accounts.find((a) => a.id === accountId);
  if (!account || account.providerId === 'gpt') return false; // GPT: MCP + Google login needs real Chrome
  const provider = providerById(account.providerId);
  const url = viewPool.get(accountId)?.webContents.getURL() || provider?.url || '';
  return isWebAgentTarget(account.providerId, url);
}
function wantRealChrome(accountId: string): boolean {
  const acct = state.accounts.find((a) => a.id === accountId);
  if (acct && acct.providerId === 'common') return false; // local page, built-in only
  const o = chromeModeOverride.get(accountId);
  if (o !== undefined) return o;
  if (!state.settings.defaultRealBrowser) return false;
  // Default-real-browser must not swallow injection providers (DeepSeek etc.):
  // real Chrome has no content.js, so nexus code blocks would never scan/execute.
  // They stay in the injected webview unless the user manually toggles globe.
  return !isInjectionProvider(accountId);
}
async function attachRealChrome(account: AccountSlot): Promise<boolean> {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const provider = providerById(account.providerId);
  const view = viewPool.get(account.id);
  const url = view?.webContents.getURL() || provider?.url || 'about:blank';
  let res: { ok: boolean; error?: string };
  try {
    res = await chromeHost.ensureAndAttach(account.id, account.partition, url, undefined, mainWindow, bounds);
  } catch (e) {
    res = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (res.ok) {
    // Race guard: user may have switched slot / cut back while Chrome was
    // attaching. Never embed over a different active slot.
    if (state.activeAccountId !== account.id || !wantRealChrome(account.id)) {
      void chromeHost.hideAllExcept(new Set());
      return false;
    }
    chromeEmbeddedId = account.id;
    layoutActiveView();
    syncChromeBounds();
    broadcast();
    return true;
  }
  console.error('[nexbr] real Chrome attach failed:', res.error);
  setExecStatus('failed', mt('真 Chrome 嵌入失败：{0}', res.error || mt('未知原因')));
  broadcast();
  return false;
}
// After returning to the built-in webview, content.js must be (re)injected
// and existing nexus code blocks rescanned: while real Chrome covered the
// slot nothing scanned them, and a bare cut-back used to leave them dead.
function rescanSlot(account: AccountSlot): void {
  const view = viewPool.get(account.id);
  if (view && !view.webContents.isDestroyed()) injectIntoView(account, view);
  for (const delay of [600, 1800, 3500]) {
    setTimeout(() => {
      if (chromeEmbeddedId === account.id) return;
      const v = viewPool.get(account.id);
      if (v && !v.webContents.isDestroyed()) {
        void v.webContents
          .executeJavaScript('try{window.__nexbrResetScan&&window.__nexbrResetScan()}catch(e){}')
          .catch(() => undefined);
      }
    }, delay);
  }
}
function detachRealChrome(account: AccountSlot): void {
  chromeModeOverride.set(account.id, false);
  if (chromeEmbeddedId === account.id) chromeEmbeddedId = null;
  void chromeHost.hideAllExcept(new Set());
  layoutActiveView();
  broadcast();
  if (isInjectionProvider(account.id)) rescanSlot(account);
}
function applyChromeMode(account: AccountSlot): void {
  if (wantRealChrome(account.id)) {
    if (chromeEmbeddedId !== account.id) void attachRealChrome(account);
  } else {
    if (chromeEmbeddedId !== null) {
      chromeEmbeddedId = null;
      void chromeHost.hideAllExcept(new Set());
    }
    layoutActiveView();
    broadcast();
    if (isInjectionProvider(account.id)) rescanSlot(account);
  }
}
const injectedSlots = new Set<string>();
const chromeHost = new NativeChromeHost();
let skillsState: { count: number | null; names: string[]; error: string | null } = { count: null, names: [], error: null };
let bridgeStatus: BridgeStatus = { port: BRIDGE_PORT, listening: false, occupied: false, error: null };
let execStatus: ExecStatus = { state: 'idle', tool: '', at: Date.now() };
const viewPool = new Map<string, WebContentsView>();
const pendingConfirms = new Map<string, (approved: boolean) => void>();
const pendingConfirmInfo = new Map<string, { accountId: string | null; tool: string }>();

// Common layer instance (deps are callbacks so state /
// views resolve at call time, after loadState()).
const commonLayer = createCommonLayer({
  accounts: () => state.accounts,
  getOrCreateView: (account) => getOrCreateView(account)
});

// CDP execution instance (deps are callbacks so state /
// views resolve at call time, after loadState()).
const cdpExecution = createCdpExecution({
  callNexusTool,
  log: (stage, providerId, accountId, ms, extra) =>
    console.log(new Date().toISOString() + ' [cdp] ' + stage + ' ' + providerId + ' ' + accountId + ' ' + Math.round(ms) + 'ms ' + (extra || '')),
  tmpDir: os.tmpdir(),
  getExecSettings: () => ({ autoExecute: state.settings.autoExecute, confirmDangerous: state.settings.confirmDangerous }),
  confirmExec: (accountId, tool, argsSummary, reason) => requestExecConfirm(accountId, tool, argsSummary, reason)
});
const slotExec = new Map<string, ExecStatus>();
const crashedSlots = new Set<string>();
const hungSlots = new Set<string>();
const loginExpiredSlots = new Set<string>();
const crashCounts = new Map<string, number>();
const lastCrashHandledAt = new Map<string, number>();
const lastFailingUrl = new Map<string, string>();
const lastGoodUrl = new Map<string, string>();
const loadingSlots = new Set<string>();
const unresponsiveTimers = new Map<string, NodeJS.Timeout>();
interface SlotUiState {
  scrollX: number;
  scrollY: number;
  ta: string[];
  inp: string[];
  ce: string[];
  url: string;
}
const slotUi = new Map<string, SlotUiState>();
const pendingUiRestore = new Set<string>();
const pendingUiSaves = new Map<string, Promise<void>>();
let lastNotification: { title: string; body: string; at: number; accountId: string | null } | null = null;

function stateFilePath(): string {
  return process.env.NEXLITE_STATE_PATH || path.join(app.getPath('userData'), 'nexlite-state.json');
}

function newSlot(providerId: string, slotIndex: number): AccountSlot {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  return {
    id: `${providerId}:${suffix}`,
    providerId,
    slotIndex,
    label: slotIndex === 1 ? mt('主号') : slotIndex === 2 ? mt('备用号') : mt('账号 {0}', slotIndex),
    partition: `persist:nexlite-${providerId}-${suffix}`,
    createdAt: Date.now()
  };
}

function defaultState(): PersistedState {
  const accounts: AccountSlot[] = [];
  for (const p of DEFAULT_PROVIDERS) {
    // Deterministic first partitions so fresh installs are predictable.
    accounts.push({
      id: `${p.id}:1`,
      providerId: p.id,
      slotIndex: 1,
      label: mt('主号'),
      partition: `persist:nexlite-${p.id}-slot-1`,
      createdAt: Date.now()
    });
  }
  return {
    providers: [...DEFAULT_PROVIDERS],
    accounts,
    activeProviderId: 'deepseek',
    activeAccountId: 'deepseek:1',
    settings: { ...DEFAULT_SETTINGS, promptTemplates: sanitizeTemplates([]) },
    windowState: null
  };
}


// ---- Custom provider favicon auto-resolve ----
// link rel=icon / apple-touch-icon first, then /favicon.ico, /favicon.png.
// Cached as data URL on the provider (persisted in state); letter fallback
// in the UI when resolution fails.
async function fetchWithTimeout(url: string, ms: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await net.fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36' }
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchIconDataUrl(iconUrl: string): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(iconUrl, 6000);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > 256 * 1024) return null;
    const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const isIco = buf.length > 4 && buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0;
    const isPng = buf.length > 4 && buf[0] === 0x89 && buf[1] === 0x50;
    const isJpeg = buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8;
    const isGif = buf.subarray(0, 3).toString('ascii') === 'GIF';
    const isSvg = ct.includes('svg') || buf.subarray(0, 256).toString('utf8').includes('<svg');
    if (!isIco && !isPng && !isJpeg && !isGif && !isSvg && !ct.startsWith('image/')) return null;
    const mime = isSvg ? 'image/svg+xml' : isPng ? 'image/png' : isJpeg ? 'image/jpeg' : isGif ? 'image/gif' : isIco ? 'image/x-icon' : ct || 'image/x-icon';
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

export async function resolveFaviconDataUrl(pageUrl: string): Promise<string | null> {
  let base: URL;
  try { base = new URL(pageUrl); } catch { return null; }
  const candidates: string[] = [];
  try {
    const res = await fetchWithTimeout(base.toString(), 8000);
    if (res.ok) {
      const html = (await res.text()).slice(0, 512 * 1024);
      const linkRe = /<link\b[^>]*>/gi;
      const scored: { href: string; score: number }[] = [];
      for (const m of html.matchAll(linkRe)) {
        const tag = m[0];
        const rel = (/rel\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] || '').toLowerCase();
        if (!rel.includes('icon')) continue;
        const href = /href\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
        if (!href) continue;
        let score = rel.includes('apple-touch-icon') ? 3 : rel === 'icon' || rel.includes('shortcut') ? 2 : 1;
        const sizes = /sizes\s*=\s*["'](\d+)x\d+["']/i.exec(tag)?.[1];
        if (sizes) score += Math.min(2, Number(sizes) / 128);
        if (/\.svg(\?|$)/i.test(href)) score += 0.5;
        scored.push({ href, score });
      }
      scored.sort((a, b) => b.score - a.score);
      for (const s of scored.slice(0, 4)) {
        try { candidates.push(new URL(s.href, res.url || base.toString()).toString()); } catch { /* skip */ }
      }
    }
  } catch { /* fall through to well-known paths */ }
  candidates.push(new URL('/favicon.ico', base.origin).toString());
  candidates.push(new URL('/favicon.png', base.origin).toString());
  for (const c of [...new Set(candidates)]) {
    const data = await fetchIconDataUrl(c);
    if (data) return data;
  }
  return null;
}

function backfillCustomProviderIcons(): void {
  for (const p of state.providers) {
    if (p.builtin || p.icon) continue;
    void resolveFaviconDataUrl(p.url).then((icon) => {
      if (icon && !p.icon) {
        p.icon = icon;
        saveState();
        broadcast();
      }
    }).catch(() => undefined);
  }
}

function loadState(): PersistedState {
  try {
    const raw = fs.readFileSync(stateFilePath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    const def = defaultState();
    const providers = Array.isArray(parsed.providers) && parsed.providers.length ? parsed.providers : def.providers;
    // Ensure builtins exist even if an older state file lacks one.
    for (const p of DEFAULT_PROVIDERS) {
      if (!providers.some((x) => x.id === p.id)) providers.push(p);
    }
    // Older state may persist a stale common-layer URL; the common page
    // is always the local data URL (see getOrCreateView).
    for (const p of providers) if (p.id === 'common') p.url = 'about:blank';
    const accounts = Array.isArray(parsed.accounts) ? parsed.accounts : def.accounts;
    for (const p of DEFAULT_PROVIDERS) {
      if (!accounts.some((a) => a.providerId === p.id)) {
        accounts.push({
          id: `${p.id}:1`,
          providerId: p.id,
          slotIndex: 1,
          label: mt('主号'),
          partition: `persist:nexlite-${p.id}-slot-1`,
          createdAt: Date.now()
        });
      }
    }
    const settings = { ...DEFAULT_SETTINGS, ...(parsed.settings || {}), shortcuts: { ...DEFAULT_SHORTCUTS, ...((parsed.settings as any)?.shortcuts || {}) } };
    settings.promptTemplates = sanitizeTemplates((parsed.settings as any)?.promptTemplates);
    if (!['dark', 'light', 'system'].includes(settings.theme as string)) settings.theme = 'dark';
    // Prompt injection defaults ON; only an explicit settings toggle turns it off.
    if (!(parsed.settings as any)?.promptInjectConfigured) settings.promptInjectEnabled = true;
    let activeProviderId = parsed.activeProviderId || def.activeProviderId;
    if (!providers.some((p) => p.id === activeProviderId)) activeProviderId = providers[0].id;
    let activeAccountId = parsed.activeAccountId || null;
    if (!accounts.some((a) => a.id === activeAccountId)) {
      activeAccountId = accounts.find((a) => a.providerId === activeProviderId)?.id || accounts[0]?.id || null;
    }
    let windowState: WindowBoundsState | null = null;
    const ws = (parsed as any).windowState;
    if (ws && Number.isFinite(ws.width) && Number.isFinite(ws.height) && ws.width >= 900 && ws.height >= 600) {
      windowState = {
        x: Number.isFinite(ws.x) ? Math.round(ws.x) : 0,
        y: Number.isFinite(ws.y) ? Math.round(ws.y) : 0,
        width: Math.min(7680, Math.round(ws.width)),
        height: Math.min(4320, Math.round(ws.height)),
        maximized: Boolean(ws.maximized)
      };
    }
    return { providers, accounts, activeProviderId, activeAccountId, settings, windowState };
  } catch {
    return defaultState();
  }
}

function saveState(): void {
  try {
    fs.mkdirSync(path.dirname(stateFilePath()), { recursive: true });
    fs.writeFileSync(stateFilePath(), JSON.stringify(state, null, 2), 'utf8');
  } catch {
    // State save failure must not crash the shell; next change retries.
  }
}

function providerById(id: string): ProviderConfig | undefined {
  return state.providers.find((p) => p.id === id);
}

function activeAccount(): AccountSlot | undefined {
  return state.accounts.find((a) => a.id === state.activeAccountId);
}

function deriveSlotStates(): Record<string, SlotRuntimeState> {
  const out: Record<string, SlotRuntimeState> = {};
  const confirmSlots = new Set<string>();
  for (const info of pendingConfirmInfo.values()) if (info.accountId) confirmSlots.add(info.accountId);
  for (const account of state.accounts) {
    let status: SlotRuntimeState['status'] = 'idle';
    if (crashedSlots.has(account.id) || hungSlots.has(account.id)) status = 'crashed';
    else if (confirmSlots.has(account.id)) status = 'confirm';
    else if (slotExec.get(account.id)?.state === 'running') status = 'running';
    else if (loginExpiredSlots.has(account.id)) status = 'login-expired';
    else if (injectedSlots.has(account.id)) status = 'ready';
    out[account.id] = {
      status,
      loading: loadingSlots.has(account.id),
      crashCount: crashCounts.get(account.id) || 0
    };
  }
  return out;
}

function currentWindowBounds(): WindowBoundsState | null {
  if (mainWindow && !mainWindow.isDestroyed()) {
    const b = mainWindow.isMaximized() ? mainWindow.getNormalBounds() : mainWindow.getBounds();
    return { x: b.x, y: b.y, width: b.width, height: b.height, maximized: mainWindow.isMaximized() };
  }
  return state.windowState || null;
}

function snapshot(): LiteSnapshot {
  return {
    version: VERSION,
    resolvedLanguage: resolvedLang(),
    providers: state.providers,
    accounts: state.accounts,
    activeProviderId: state.activeProviderId,
    activeAccountId: state.activeAccountId,
    settings: state.settings,
    nexusOnline,
    coreOnline,
    bridge: bridgeStatus,
    exec: execStatus,
    execHistory,
    execCards,
    chromeEmbedded: chromeEmbeddedId !== null && chromeEmbeddedId === state.activeAccountId,
    injectedSlots: [...injectedSlots],
    skills: skillsState,
    loadedAccountIds: [...viewPool.keys()],
    slotStates: deriveSlotStates(),
    windowBounds: currentWindowBounds(),
    lastNotification
  };
}

function accountIdForWebContents(wc: WebContents): string | null {
  for (const [id, view] of viewPool) {
    if (view.webContents === wc) return id;
  }
  return null;
}

function slotLabel(accountId: string): string {
  const account = state.accounts.find((a) => a.id === accountId);
  if (!account) return mt('槽位');
  const provider = providerById(account.providerId);
  return `${provider?.shortName || account.providerId} #${account.slotIndex} ${account.label}`;
}

function showSystemNotification(title: string, body: string, accountId: string | null): void {
  lastNotification = { title, body, at: Date.now(), accountId };
  broadcast();
  try {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title, body, icon: iconPath() });
    n.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
      if (accountId && state.accounts.some((a) => a.id === accountId)) activateAccount(accountId);
    });
    n.show();
  } catch {
    // Notification failure must never break exec flow.
  }
}

function notifyIfUnfocused(title: string, body: string, accountId: string | null): void {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused() && !mainWindow.isMinimized()) return;
  showSystemNotification(title, body, accountId);
}

function isLoginUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const s = `${u.hostname}${u.pathname}`.toLowerCase();
    if (/(callback|oauth\/authorize|consent)/.test(s)) return false;
    return /(login|sign-in|signin|sign_in|chooseaccount|identifier)/.test(s) || /(^|\.)auth\./.test(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function checkLoginUrl(accountId: string, url: string): void {
  if (!url || url === 'about:blank') return;
  const was = loginExpiredSlots.has(accountId);
  if (isLoginUrl(url)) loginExpiredSlots.add(accountId);
  else loginExpiredSlots.delete(accountId);
  if (loginExpiredSlots.has(accountId) !== was) broadcast();
}

function cleanupSlotRuntime(accountId: string): void {
  slotExec.delete(accountId);
  crashedSlots.delete(accountId);
  hungSlots.delete(accountId);
  loginExpiredSlots.delete(accountId);
  crashCounts.delete(accountId);
  lastCrashHandledAt.delete(accountId);
  lastFailingUrl.delete(accountId);
  lastGoodUrl.delete(accountId);
  loadingSlots.delete(accountId);
  injectedSlots.delete(accountId);
  slotUi.delete(accountId);
  pendingUiRestore.delete(accountId);
  const timer = unresponsiveTimers.get(accountId);
  if (timer) clearTimeout(timer);
  unresponsiveTimers.delete(accountId);
}

function broadcast(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('lite:stateChanged', snapshot());
  }
}

function iconPath(): string {
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, 'icon.png')]
    : [path.join(__dirname, '..', '..', 'build', 'icon.png')];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

function isAuthPopup(url: string, providerUrl: string): boolean {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const providerHost = new URL(providerUrl).hostname.toLowerCase();
    if (host === providerHost || host.endsWith(`.${providerHost}`)) return true;
    return /(^|\.)accounts\.google\.com$|(^|\.)auth\.|(^|\.)login\.|claude\.ai$|chatgpt\.com$|openai\.com$|deepseek\.com$|moonshot\.cn$/.test(host);
  } catch {
    return false;
  }
}

function configurePopupHandling(contents: WebContents, account: AccountSlot): void {
  const provider = providerById(account.providerId);
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && provider && isAuthPopup(url, provider.url)) {
      // OAuth/login popup: same partition keeps the login state in this slot.
      const child = new BrowserWindow({
        width: 560,
        height: 720,
        autoHideMenuBar: true,
        icon: iconPath(),
        webPreferences: {
          partition: account.partition,
          preload: path.join(__dirname, 'webviewPreload.js'),
          contextIsolation: true,
          nodeIntegration: false
        }
      });
      configurePartitionSession(account.partition);
      child.webContents.setUserAgent(getCleanChromeUA(child.webContents.getUserAgent()));
      configurePopupHandling(child.webContents, account);
      void child.loadURL(url);
      return { action: 'deny' };
    }
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
}

const injectViewInFlight = new Map<string, number>();
function injectIntoView(account: AccountSlot, view: WebContentsView): void {
  console.log('[Nexbr] injectIntoView', account.id, view.webContents.getURL(), state.settings.webagentEnabled);
  if (!state.settings.webagentEnabled) return;
  const started = injectViewInFlight.get(account.id) || 0;
  if (started && Date.now() - started < 5000) return; // stale lock expires: blank-page inject must not block the real page
  const url = view.webContents.getURL();
  if (!url || url === 'about:blank' || url.startsWith('chrome:')) return;
  if (!isWebAgentTarget(account.providerId, url)) return;
  injectViewInFlight.set(account.id, Date.now());
  void injectWebAgent(view, account.providerId, {
    providerId: account.providerId,
    autoExecute: state.settings.autoExecute,
    workspaceDir: state.settings.workspaceDir,
    maxSteps: state.settings.maxSteps,
    confirmDangerous: state.settings.confirmDangerous,
    foldProcess: state.settings.foldProcess,
    autoRetry: state.settings.autoRetry,
    reviewSafeMode: state.settings.reviewSafeMode,
    silentMemory: state.settings.silentMemory,
    desensitization: state.settings.desensitization,
    sendDelay: state.settings.sendDelay,
    protocolReminder: state.settings.protocolReminder,
    exclusiveMcpPath: state.settings.exclusiveMcpPath,
    skillsPath: state.settings.skillsPath,
    language: state.settings.language === 'system' ? (resolvedLang() === 'zh' ? 'zh-CN' : 'en-US') : state.settings.language
  }).then((ok) => {
    console.log('[Nexbr] inject result', account.id, ok);
    injectViewInFlight.delete(account.id);
    if (ok) { injectedSlots.add(account.id); setSlotExec(account.id, 'idle', 'WebAgent 已注入', { notify: false }); }
    else if (isWebAgentTarget(account.providerId, view.webContents.getURL())) setSlotExec(account.id, 'failed', mt('WebAgent 注入失败：content.js 未加载，命令不会执行'));
  }).catch(() => injectViewInFlight.delete(account.id));
}

let shortcutRecording = false;

// Global shortcut interception: attached to the main window AND every slot
// webview, so configured combos work no matter where focus is (including
// inside the embedded web page). preventDefault stops the page/renderer
// from also handling the key, so each press fires exactly once.
const shortcutAttached = new WeakSet<object>();
function attachShortcutInterception(wc: Electron.WebContents): void {
  if (shortcutAttached.has(wc)) return;
  shortcutAttached.add(wc);
  wc.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat || shortcutRecording) return;
    const send = (action: string) => {
      e.preventDefault();
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('lite:shortcut', action);
    };
    if (input.alt && !input.control && !input.meta && /^[1-8]$/.test(input.key)) {
      send('altSlot:' + input.key);
      return;
    }
    const shortcuts = state.settings.shortcuts || ({} as Record<string, string>);
    for (const [action, combo] of Object.entries(shortcuts)) {
      if (combo && matchesConfiguredCombo(input, combo)) { send(action); return; }
    }
  });
}

function matchesConfiguredCombo(
  input: { key: string; control: boolean; meta: boolean; alt: boolean; shift: boolean },
  combo: string
): boolean {
  const parts = combo.split('+').map((p) => p.trim().toLowerCase());
  const key = (parts[parts.length - 1] || '').toLowerCase();
  if (!key) return false;
  const wantCtrl = parts.includes('ctrl') || parts.includes('control') || parts.includes('cmd') || parts.includes('meta') || parts.includes('command');
  const wantAlt = parts.includes('alt');
  const wantShift = parts.includes('shift');
  const gotKey = input.key.length === 1 ? input.key.toLowerCase() : input.key.toLowerCase();
  return gotKey === key && (input.control || input.meta) === wantCtrl && input.alt === wantAlt && input.shift === wantShift;
}

function handleCrash(account: AccountSlot, view: WebContentsView, reason: string, failingUrl?: string): void {
  if (!state.accounts.some((a) => a.id === account.id)) return;
  const now = Date.now();
  if (now - (lastCrashHandledAt.get(account.id) || 0) < 2500) return;
  lastCrashHandledAt.set(account.id, now);
  if (failingUrl) lastFailingUrl.set(account.id, failingUrl);
  const count = (crashCounts.get(account.id) || 0) + 1;
  crashCounts.set(account.id, count);
  crashedSlots.add(account.id);
  hungSlots.delete(account.id);
  // Preserve draft/scroll for the recovery reload.
  pendingUiRestore.add(account.id);
  void saveSlotUi(account.id).then(() => pendingUiRestore.add(account.id));
  if (count <= 1) {
    setSlotExec(account.id, 'failed', mt('页面崩溃，正在自动重载'));
    broadcast();
    setTimeout(() => {
      if (!state.accounts.some((a) => a.id === account.id)) return;
      try {
        const cur = view.webContents.getURL();
        const good = lastGoodUrl.get(account.id);
        const providerUrl = providerById(account.providerId)?.url || 'about:blank';
        const failUrl = failingUrl || lastFailingUrl.get(account.id);
        // Never reload the exact URL that just failed (that loops forever);
        // fall back to the last good page, then the provider home.
        let target = good && good !== failUrl ? good : providerUrl;
        if (cur && !/^chrome:/i.test(cur) && cur !== 'about:blank' && cur !== failUrl) target = cur;
        if (target === failUrl) target = providerUrl !== failUrl ? providerUrl : 'about:blank';
        pendingUiRestore.add(account.id);
        void view.webContents.loadURL(target).catch(() => undefined);
      } catch {
        // view gone; slot row stays red until user refreshes
      }
    }, 900);
  } else {
    setSlotExec(account.id, 'failed', mt('页面连续崩溃 {0} 次，已停止自动重载', count));
    notifyIfUnfocused(mt('Nexbr 槽位崩溃'), mt('{0}: repeated crashes, auto-reload stopped ({1})', slotLabel(account.id), reason), account.id);
    broadcast();
  }
}

function saveSlotUi(accountId: string): Promise<void> {
  const running = pendingUiSaves.get(accountId);
  if (running) return running;
  const p = doSaveSlotUi(accountId).finally(() => {
    if (pendingUiSaves.get(accountId) === p) pendingUiSaves.delete(accountId);
  });
  pendingUiSaves.set(accountId, p);
  return p;
}

async function doSaveSlotUi(accountId: string): Promise<void> {
  const view = viewPool.get(accountId);
  if (!view || view.webContents.isDestroyed()) return;
  try {
    const r = await view.webContents.executeJavaScript(`(() => {
      try {
        const ta = [...document.querySelectorAll('textarea')].map((e) => (e).value || '').map((v) => v.slice(0, 20000));
        const inp = [...document.querySelectorAll('input[type="text"],input[type="search"],input:not([type])')].map((e) => (e).value || '').map((v) => v.slice(0, 20000));
        const ce = [...document.querySelectorAll('[contenteditable="true"],[contenteditable=""]')].map((e) => (e.innerText || '').slice(0, 20000));
        return { scrollX: window.scrollX || 0, scrollY: window.scrollY || 0, ta, inp, ce, url: location.href };
      } catch { return null; }
    })()`);
    if (r && typeof r === 'object') slotUi.set(accountId, r as SlotUiState);
  } catch {
    // page mid-navigation; last saved state stands
  }
}

async function restoreSlotUi(accountId: string): Promise<boolean> {
  const inflight = pendingUiSaves.get(accountId);
  if (inflight) {
    try { await inflight; } catch { /* ignore */ }
  }
  const saved = slotUi.get(accountId);
  const view = viewPool.get(accountId);
  if (!saved || !view || view.webContents.isDestroyed()) return true;
  try {
    const currentUrl = view.webContents.getURL();
    const samePage = (() => {
      try {
        const a = new URL(saved.url);
        const b = new URL(currentUrl);
        return a.origin === b.origin && a.pathname === b.pathname;
      } catch {
        return false;
      }
    })();
    if (!samePage) return true;
    const found = await view.webContents.executeJavaScript(`
      (() => {
        const d = ${JSON.stringify(saved)};
        try { window.scrollTo(d.scrollX || 0, d.scrollY || 0); } catch {}
        const setVal = (el, v) => {
          try {
            const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(el, v); else el.value = v;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          } catch {}
        };
        const tas = [...document.querySelectorAll('textarea')];
        (d.ta || []).forEach((v, i) => { if (v && tas[i] && !tas[i].value) setVal(tas[i], v); });
        const inps = [...document.querySelectorAll('input[type="text"],input[type="search"],input:not([type])')];
        (d.inp || []).forEach((v, i) => { if (v && inps[i] && !inps[i].value) setVal(inps[i], v); });
        const ces = [...document.querySelectorAll('[contenteditable="true"],[contenteditable=""]')];
        (d.ce || []).forEach((v, i) => {
          if (!v || !ces[i]) return;
          if ((ces[i].innerText || '').trim()) return;
          try {
            ces[i].focus();
            const ok = document.execCommand('insertText', false, v);
            if (!ok) ces[i].textContent = v;
            ces[i].dispatchEvent(new InputEvent('input', { bubbles: true, data: v }));
          } catch {}
        });
        return tas.length + inps.length + ces.length;
      })()
    `);
    return typeof found === 'number' && found > 0;
  } catch {
    // restore is best-effort; caller may retry while the SPA mounts its editor
    return false;
  }
}

function queueRestore(accountId: string, attempt = 0): void {
  pendingUiRestore.add(accountId);
  void restoreSlotUi(accountId).then((ok) => {
    if (ok) {
      pendingUiRestore.delete(accountId);
      return;
    }
    if (attempt < 8 && pendingUiRestore.has(accountId) && state.accounts.some((a) => a.id === accountId)) {
      setTimeout(() => queueRestore(accountId, attempt + 1), 700);
    }
  }).catch(() => undefined);
}

async function cloneSlotStorage(src: AccountSlot, dst: AccountSlot): Promise<void> {
  configurePartitionSession(dst.partition);
  const srcSes = session.fromPartition(src.partition);
  const dstSes = session.fromPartition(dst.partition);
  // Cookies: copy every cookie from source session to destination session.
  try {
    const cookies = await srcSes.cookies.get({});
    for (const c of cookies as any[]) {
      const domain = String(c.domain || '').replace(/^\./, '');
      if (!domain || !c.name) continue;
      const url = `${c.secure ? 'https' : 'http'}://${domain}${c.path || '/'}`;
      try {
        await dstSes.cookies.set({
          url,
          name: c.name,
          value: c.value || '',
          domain: c.domain,
          path: c.path || '/',
          secure: Boolean(c.secure),
          httpOnly: Boolean(c.httpOnly),
          expirationDate: c.expirationDate,
          sameSite: c.sameSite
        } as any);
      } catch { /* skip bad cookie */ }
    }
  } catch { /* cookie copy best-effort */ }
  // localStorage/sessionStorage of the source page's current origin.
  let dump: any = null;
  const srcView = getOrCreateView(src);
  try {
    dump = await srcView.webContents.executeJavaScript(`(() => {
      try {
        const local = {}; const sess = {};
        for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k) local[k] = localStorage.getItem(k); }
        for (let i = 0; i < sessionStorage.length; i++) { const k = sessionStorage.key(i); if (k) sess[k] = sessionStorage.getItem(k); }
        return { origin: location.origin, local, session: sess };
      } catch { return null; }
    })()`);
  } catch { dump = null; }
  if (!dump || !dump.origin || dump.origin === 'null') return;
  const dstView = getOrCreateView(dst);
  // Wait until the clone's page lands on the same origin, then seed storage + reload.
  for (let i = 0; i < 25; i++) {
    try {
      const origin = await dstView.webContents.executeJavaScript('location.origin');
      if (origin === dump.origin) {
        await dstView.webContents.executeJavaScript(`
          (() => {
            const d = ${JSON.stringify(dump)};
            try { for (const [k, v] of Object.entries(d.local || {})) localStorage.setItem(k, v); } catch {}
            try { for (const [k, v] of Object.entries(d.session || {})) sessionStorage.setItem(k, v); } catch {}
          })()
        `);
        try { dstView.webContents.reload(); } catch {}
        return;
      }
    } catch { /* page loading */ }
    await new Promise((r) => setTimeout(r, 400));
  }
}

function getOrCreateView(account: AccountSlot): WebContentsView {
  const existing = viewPool.get(account.id);
  if (existing) {
    // A reused common view still showing a stale URL must reload the
    // local page; an already-local one keeps its conversation.
    if (account.providerId === 'common' && !existing.webContents.getURL().startsWith('data:text/html')) {
      void existing.webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(COMMON_HTML));
    }
    return existing;
  }
  const provider = providerById(account.providerId);
  const view = new WebContentsView({
    webPreferences: {
      partition: account.partition,
      preload: path.join(__dirname, 'webviewPreload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  viewPool.set(account.id, view);
  configurePartitionSession(account.partition);
  view.webContents.setUserAgent(getCleanChromeUA(view.webContents.getUserAgent()));
  configurePopupHandling(view.webContents, account);
  const wc = view.webContents;
  const maybeInject = () => injectIntoView(account, view);
  wc.on('console-message', (_e, level, message) => { if (level >= 2) console.log('[Nexbr page]', account.id, message.slice(0, 500)); });
  wc.on('dom-ready', () => {
    maybeInject();
    checkLoginUrl(account.id, wc.getURL());
    if (pendingUiRestore.has(account.id)) queueRestore(account.id);
  });
  wc.on('did-navigate', (_e, url) => { maybeInject(); checkLoginUrl(account.id, url); });
  wc.on('did-navigate-in-page', (_e, url) => { checkLoginUrl(account.id, url); }); // SPA route change: content.js guard already loaded, re-executing 520KB only risks duplicate observers
  wc.on('did-start-loading', () => { loadingSlots.add(account.id); broadcast(); });
  wc.on('did-stop-loading', () => { loadingSlots.delete(account.id); broadcast(); });
  wc.on('did-finish-load', () => {
    const u = wc.getURL();
    // An error page finishing must NOT reset the crash counter (that would
    // re-arm the auto-reload and loop on a permanently failing URL).
    if (u && u !== lastFailingUrl.get(account.id)) {
      crashCounts.delete(account.id);
      crashedSlots.delete(account.id);
      hungSlots.delete(account.id);
      lastCrashHandledAt.delete(account.id);
      lastFailingUrl.delete(account.id);
    }
    if (u && u !== 'about:blank' && !/^chrome:/i.test(u) && u !== lastFailingUrl.get(account.id)) lastGoodUrl.set(account.id, u);
    checkLoginUrl(account.id, u);
    if (pendingUiRestore.has(account.id)) queueRestore(account.id);
    maybeInject();
    broadcast();
  });
  wc.on('render-process-gone', (_e, details) => handleCrash(account, view, mt('页面崩溃({0})', details?.reason || 'unknown')));
  wc.on('unresponsive', () => {
    hungSlots.add(account.id);
    broadcast();
    const old = unresponsiveTimers.get(account.id);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => {
      unresponsiveTimers.delete(account.id);
      // 'responsive' would have cleared this timer; still firing = still hung.
      try {
        if (!wc.isDestroyed()) handleCrash(account, view, mt('页面无响应'));
      } catch { /* gone */ }
      broadcast();
    }, 6000);
    unresponsiveTimers.set(account.id, timer);
  });
  wc.on('responsive', () => {
    const timer = unresponsiveTimers.get(account.id);
    if (timer) clearTimeout(timer);
    unresponsiveTimers.delete(account.id);
    hungSlots.delete(account.id);
    broadcast();
  });
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3 = aborted by a newer navigation
    handleCrash(account, view, mt('加载失败({0} {1})', desc || code, url || ''), url || undefined);
  });
  attachShortcutInterception(wc);
  // Background account views must not be timer-throttled: common-layer
  // agents and CDP backfill run while another slot is in front.
  try { wc.setBackgroundThrottling(false); } catch { /* older Electron */ }
  cdpExecution.attach(account, view); // skips the common account itself
  if (account.providerId === 'common') {
    void view.webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(COMMON_HTML));
  } else if (provider) {
    void view.webContents.loadURL(provider.url);
  }
  return view;
}

function layoutActiveView(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  for (const [id, view] of viewPool) {
    const isActive = id === state.activeAccountId && chromeEmbeddedId !== id;
    if (isActive && viewVisible) {
      if (!mainWindow.contentView.children.includes(view)) {
        mainWindow.contentView.addChildView(view);
      }
      view.setBounds(bounds);
      view.setVisible(true);
    } else {
      view.setVisible(false);
      if (mainWindow.contentView.children.includes(view)) {
        mainWindow.contentView.removeChildView(view);
      }
    }
  }
}

let chromeResyncTimer: NodeJS.Timeout | null = null;

// The hosted Chrome is an owned WS_POPUP window (Nex design), not a true child:
// it only stays glued to the web area if every host-window geometry change
// repositions it. Nex syncs on move/resize; Nexbr originally synced only on
// renderer layout changes, so Chrome floated and covered the toolbar.
function syncChromeBounds(): void {
  if (!chromeEmbeddedId || !mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized() || !viewVisible) return;
  void chromeHost.setBounds(chromeEmbeddedId, mainWindow, bounds);
  // Chrome can reset its clip region while repainting after a move/attach;
  // re-assert bounds+region once it settles.
  if (chromeResyncTimer) clearTimeout(chromeResyncTimer);
  chromeResyncTimer = setTimeout(() => {
    if (chromeEmbeddedId && mainWindow && !mainWindow.isDestroyed() && !mainWindow.isMinimized() && viewVisible) {
      void chromeHost.setBounds(chromeEmbeddedId, mainWindow, bounds);
    }
  }, 350);
}

function activateAccount(accountId: string): void {
  const prevId = state.activeAccountId;
  if (prevId && prevId !== accountId) void saveSlotUi(prevId);
  if (chromeEmbeddedId && chromeEmbeddedId !== accountId) {
    chromeEmbeddedId = null;
    void chromeHost.hideAllExcept(new Set());
  }
  const account = state.accounts.find((a) => a.id === accountId);
  if (!account) return;
  state.activeAccountId = account.id;
  state.activeProviderId = account.providerId;
  const view = getOrCreateView(account);
  saveState();
  layoutActiveView();
  // Manual globe choice sticks for the session: activation (including
  // re-selecting the same slot) must not silently clear it back to
  // built-in. Default (no manual choice) still keeps injection providers
  // built-in via wantRealChrome; webagent click auto-detaches to inject.
  applyChromeMode(account);
  // Restore only after the view is attached/laid out, else scrollTo/fills no-op.
  if (slotUi.has(account.id) || pendingUiSaves.has(account.id)) {
    if (view.webContents.isLoading() || view.webContents.getURL() === 'about:blank' || view.webContents.getURL() === '') {
      queueRestore(account.id);
    } else {
      queueRestore(account.id);
    }
  }
  broadcast();
}

function ensureProviderSlot(providerId: string): AccountSlot {
  const existing = state.accounts
    .filter((a) => a.providerId === providerId)
    .sort((a, b) => a.slotIndex - b.slotIndex)[0];
  if (existing) return existing;
  const slot = newSlot(providerId, 1);
  state.accounts.push(slot);
  return slot;
}

function setSlotExec(
  accountId: string | null,
  stateName: ExecStatus['state'],
  tool: string,
  opts?: { notify?: boolean }
): void {
  const prev = accountId ? slotExec.get(accountId) : undefined;
  execStatus = { state: stateName, tool, at: Date.now() };
  if (accountId) slotExec.set(accountId, execStatus);
  if (tool && stateName !== 'idle') {
    execHistory = [execStatus, ...execHistory].slice(0, 20);
  }
  if (
    opts?.notify !== false &&
    accountId &&
    (stateName === 'done' || stateName === 'failed') &&
    (prev?.state === 'running' || prev?.state === 'confirm')
  ) {
    notifyIfUnfocused(
      mt('Nexbr 执行完成'),
      stateName === 'done' ? mt('执行完成：{0}（{1}）', tool, slotLabel(accountId)) : mt('执行失败：{0}（{1}）', tool, slotLabel(accountId)),
      accountId
    );
  }
  broadcast();
}

function setExecStatus(stateName: ExecStatus['state'], tool: string): void {
  setSlotExec(state.activeAccountId, stateName, tool, { notify: false });
}

const injectInFlight = new Set<string>();
const protocolSentFor = new Map<string, string>(); // slotId -> conversation URL already carrying full protocol
let lastInjectOkAt = 0;
async function injectPromptToActive(text: string, autoSend?: boolean): Promise<{ ok: boolean; error?: string }> {
  const account = activeAccount();
  if (account && injectInFlight.has(account.id)) return { ok: true }; // dedupe double-click/race: first send wins
  if (account) injectInFlight.add(account.id);
  try {
    return await injectPromptInner(text, autoSend);
  } finally {
    if (account) injectInFlight.delete(account.id);
  }
}
async function injectPromptInner(text: string, autoSend?: boolean): Promise<{ ok: boolean; error?: string }> {
  const account = activeAccount();
  if (!account) return { ok: false, error: mt('没有当前槽位') };
  const provider = providerById(account.providerId);
  if (!provider) return { ok: false, error: mt('未知平台') };
  if (chromeEmbeddedId === account.id) {
    if (isInjectionProvider(account.id)) {
      // Clicking webagent means "inject": auto-return to the built-in
      // webview instead of erroring, then continue with the injection.
      detachRealChrome(account);
      await new Promise((r) => setTimeout(r, 400));
    } else {
      return { ok: false, error: mt('真 Chrome 模式下无法注入，请切回内置浏览器') };
    }
  }
  const view = getOrCreateView(account);
  for (let i = 0; i < 40; i++) {
    try {
      const ready = await view.webContents.executeJavaScript('document.readyState');
      if (ready === 'complete' || ready === 'interactive') break;
    } catch { /* page still navigating */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const script = `
    (async () => {
      const inputSelectors = ${JSON.stringify(provider.inputSelectors)};
      const sendSelectors = ${JSON.stringify(provider.sendSelectors)};
      const text = ${JSON.stringify(text)};
      const autoSend = ${JSON.stringify(Boolean(autoSend))};
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      let el = null;
      const isEditEl = (node) => { let n = node; for (let d = 0; d < 6 && n; d++) { if (/edit|modify/i.test(String(n.className || '') + ' ' + String(n.id || ''))) return true; n = n.parentElement; } return false; };
      const pickEditor = () => {
        let best = null, bestBottom = -1;
        for (const sel of inputSelectors) {
          for (const cand of document.querySelectorAll(sel)) {
            if (isEditEl(cand)) continue;
            const r = cand.getBoundingClientRect();
            if (r.width > 40 && r.height > 10 && r.bottom > bestBottom) { best = cand; bestBottom = r.bottom; }
          }
          if (best) return best;
        }
        return best;
      };
      for (let wait = 0; wait < 20 && !el; wait++) {
        el = pickEditor();
        if (!el) await sleep(200);
      }
      if (!el) return { ok: false, error: ${JSON.stringify(mt('未找到输入框'))} };
      const frag0 = text.trim().slice(0, 24);
      const bodyBefore = document.body ? document.body.innerText : '';
      const fragCountBefore = frag0 ? bodyBefore.split(frag0).length - 1 : 0;
      const editorNow = el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el.value : el.innerText || el.textContent || '';
      if (autoSend && fragCountBefore > 0 && !editorNow.includes(frag0)) {
        return { ok: true, already: true };
      }
      const readVal = () => (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el.value : el.innerText || el.textContent || '');
      el.focus();
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, text); else el.value = text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        document.execCommand('selectAll', false, null);
        if (!document.execCommand('insertText', false, text)) el.textContent = text;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text }));
      }
      await sleep(250);
      if (readVal().trim().length < Math.min(20, text.trim().length)) {
        return { ok: false, error: ${JSON.stringify(mt('填入后校验不到文本'))} };
      }
      if (!autoSend) return { ok: true };
      const frag = text.trim().slice(0, 24);
      const sent = () => {
        // React may replace the composer node on send: the captured el is
        // detached and still holds the protocol text, so readVal() alone
        // never clears. Detached editor or a fresh empty composer = sent.
        if (!document.contains(el)) return true;
        if (readVal().trim().length === 0) return true;
        const fresh = pickEditor();
        if (fresh && fresh !== el && (fresh.tagName === 'TEXTAREA' || fresh.tagName === 'INPUT' ? fresh.value : fresh.innerText || '').trim().length === 0) return true;
        const body = document.body ? document.body.innerText : '';
        // Textarea value is NOT in body.innerText, so a sent message adds
        // exactly ONE occurrence. The old >before+1 check never passed,
        // the retry click then hit the just-sent message's edit icon
        // (global div[role=button] selector) and opened edit mode.
        return frag.length > 0 && (body.split(frag).length - 1) > fragCountBefore;
      };
      const findSend = () => {
        // Composer-scoped only: never a global first-match, which on
        // DeepSeek is a message action (edit/copy) div[role=button].
        let scope = el;
        for (let depth = 0; depth < 6 && scope && scope.parentElement; depth++) scope = scope.parentElement;
        const er = el.getBoundingClientRect();
        const usable = (b) => {
          if (!b || b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
          const r = b.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          if (r.bottom < er.top - 8) return false; // above composer = message actions
          const label = String(b.getAttribute('aria-label') || b.title || '');
          if (/edit|copy|regenerate|like|dislike|share/i.test(label)) return false;
          return true;
        };
        for (const sel of sendSelectors) {
          for (const btn of scope.querySelectorAll(sel)) if (usable(btn)) return btn;
        }
        let node = el;
        for (let depth = 0; depth < 6 && node; depth++) {
          node = node.parentElement;
          if (!node) break;
          const btns = Array.from(node.querySelectorAll('button, div[role="button"]')).filter(usable);
          if (btns.length) return btns[btns.length - 1];
        }
        return null;
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        const btn = findSend();
        if (btn) btn.click();
        else if (el.tagName !== 'TEXTAREA') {
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
          el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
        }
        for (let i = 0; i < 10; i++) { await sleep(200); if (sent()) return { ok: true }; }
        if (readVal().trim().length === 0) return { ok: true };
      }
      return { ok: false, error: ${JSON.stringify(mt('已填入但发送未确认（输入框未清空）'))} };
    })()
  `;
  try {
    const r = await view.webContents.executeJavaScript(script);
    return r && typeof r === 'object' ? r : { ok: Boolean(r) };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message || e) };
  }
}


async function buildWebAgentPromptFor(templateId?: string): Promise<string> {
  const tpl = templateId
    ? (state.settings.promptTemplates || []).find((t) => t.id === templateId)
    : undefined;
  if (tpl && !tpl.isDefault) return tpl.content;
  return buildWebAgentPrompt(state.settings.workspaceDir);
}

async function buildWebAgentPrompt(_workspaceDir: string): Promise<string> {
  return injectPromptFor(resolvedLang());
}

function resolvedDark(): boolean {
  if (state.settings.theme === 'light') return false;
  if (state.settings.theme === 'system') {
    const v = (nativeTheme as any).shouldUseDarkColors;
    return typeof v === 'function' ? Boolean(v.call(nativeTheme)) : Boolean(v);
  }
  return true;
}

let windowSaveTimer: NodeJS.Timeout | null = null;
function persistWindowState(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const b = mainWindow.isMaximized() ? mainWindow.getNormalBounds() : mainWindow.getBounds();
  state.windowState = { x: b.x, y: b.y, width: b.width, height: b.height, maximized: mainWindow.isMaximized() };
  saveState();
}
function schedulePersistWindowState(): void {
  if (windowSaveTimer) clearTimeout(windowSaveTimer);
  windowSaveTimer = setTimeout(() => {
    windowSaveTimer = null;
    persistWindowState();
    broadcast();
  }, 400);
}

function createWindow(): void {
  const saved = state.windowState;
  mainWindow = new BrowserWindow({
    width: saved?.width || 1280,
    height: saved?.height || 840,
    ...(saved ? { x: saved.x, y: saved.y } : {}),
    minWidth: 900,
    minHeight: 600,
    frame: false,
    title: 'Nexbr',
    show: process.env.NEXLITE_HIDDEN !== '1',
    backgroundColor: resolvedDark() ? '#0A0A0A' : '#FAFAFA',
    icon: iconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  if (saved?.maximized) mainWindow.maximize();
  Menu.setApplicationMenu(null);
  if (process.env.NEXLITE_DEV_URL) {
    void mainWindow.loadURL(process.env.NEXLITE_DEV_URL);
  attachShortcutInterception(mainWindow.webContents);
  } else if (!app.isPackaged && process.env.NEXLITE_DEV === '1') {
    void mainWindow.loadURL('http://127.0.0.1:5174');
  } else {
    void mainWindow.loadFile(path.join(__dirname, '..', '..', 'dist', 'index.html'));
  }
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.on('move', () => { syncChromeBounds(); schedulePersistWindowState(); });
  mainWindow.on('resize', () => { syncChromeBounds(); schedulePersistWindowState(); });
  mainWindow.on('maximize', schedulePersistWindowState);
  mainWindow.on('unmaximize', schedulePersistWindowState);
  mainWindow.on('maximize', syncChromeBounds);
  mainWindow.on('unmaximize', syncChromeBounds);
  mainWindow.on('restore', syncChromeBounds);
  mainWindow.on('show', syncChromeBounds);
  mainWindow.on('minimize', () => {
    void chromeHost.hideAllExcept(new Set());
  });
  mainWindow.on('hide', () => {
    void chromeHost.hideAllExcept(new Set());
  });
  const account = activeAccount() || ensureProviderSlot(state.activeProviderId);
  getOrCreateView(account);
  layoutActiveView();
  // Honor defaultRealBrowser on startup too; without this the setting says
  // "real Chrome" while nothing is embedded, and the first globe click
  // toggled the (invisible) mode off instead of opening Chrome.
  setTimeout(() => applyChromeMode(account), 600);
}

// common:chat / common:export are only for the local common-layer page.
// The preload bridge exists in every webview, so gate on the sender:
// it must be the common account's view showing the local data URL,
// never a third-party AI page.
function isCommonLayerSender(wc: WebContents): boolean {
  const accountId = accountIdForWebContents(wc);
  if (!accountId) return false;
  const account = state.accounts.find((a) => a.id === accountId);
  return !!account && account.providerId === 'common' && wc.getURL().startsWith('data:text/html');
}

// Shared execution-confirmation card (right panel). Used by the WebAgent
// IPC path and by CDP auto-execution so both honour the same
// autoExecute / confirmDangerous settings. reason 'manual' (autoExecute
// off) always asks; 'dangerous' asks only when confirmDangerous is on.
async function requestExecConfirm(accountId: string | null, tool: string, argsSummary: string, reason?: string): Promise<boolean> {
  if (reason !== 'manual' && !state.settings.confirmDangerous) return true;
  const id = `confirm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  pendingConfirmInfo.set(id, { accountId, tool });
  upsertExecCard({ id, accountId, tool, argsSummary: argsSummary.slice(0, 400), state: 'confirm', resultSummary: '' });
  setSlotExec(accountId, 'confirm', tool, { notify: false });
  notifyIfUnfocused(mt('Nexbr 危险操作待确认'), mt('危险操作待确认：{0}', tool), accountId);
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  mainWindow.webContents.send('lite:execConfirmRequest', { id, tool, argsSummary: argsSummary.slice(0, 300) });
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      pendingConfirms.delete(id);
      pendingConfirmInfo.delete(id);
      upsertExecCard({ id, state: 'failed', resultSummary: mt('确认超时已拒绝') });
      setSlotExec(accountId, 'failed', tool);
      resolve(false);
    }, 120_000);
    pendingConfirms.set(id, (approved) => {
      clearTimeout(timer);
      resolve(approved);
    });
  });
}

function registerIpc(): void {
  ipcMain.handle('common:chat', async (e, payload: { providerId?: string; messages?: unknown }) => {
    if (!isCommonLayerSender(e.sender)) return { ok: false, error: 'common:chat is only available to the local common-layer page' };
    return commonLayer.chat(String(payload?.providerId || 'gpt'), payload?.messages || [], e.sender);
  });
  ipcMain.handle('common:export', async (e, payload: { name?: string; text?: string }) => {
    if (!isCommonLayerSender(e.sender)) return { ok: false, error: 'common:export is only available to the local common-layer page' };
    const name = String(payload?.name || 'common-chat.txt').replace(/[\\/:*?"<>|]/g, '_');
    const res = await dialog.showSaveDialog({
      defaultPath: path.join(app.getPath('downloads'), name),
      filters: [{ name: 'Text', extensions: ['txt'] }]
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(res.filePath, '\ufeff' + String(payload?.text || ''), 'utf8');
    return { ok: true, path: res.filePath };
  });
  ipcMain.handle('lite:getState', () => snapshot());
  ipcMain.handle('webview:setBounds', (_e, b: WebViewBounds) => {
    bounds = {
      x: Math.round(b.x),
      y: Math.round(b.y),
      width: Math.max(0, Math.round(b.width)),
      height: Math.max(0, Math.round(b.height))
    };
    layoutActiveView();
    syncChromeBounds();
  });
  ipcMain.handle('webview:setVisible', (_e, visible: boolean) => {
    viewVisible = Boolean(visible);
    layoutActiveView();
    if (!viewVisible) void chromeHost.hideAllExcept(new Set());
    else if (chromeEmbeddedId && mainWindow) {
      const account = state.accounts.find((a) => a.id === chromeEmbeddedId);
      const provider = account ? providerById(account.providerId) : undefined;
      if (account && provider) void chromeHost.ensureAndAttach(account.id, account.partition, provider.url, undefined, mainWindow, bounds);
    }
  });
  ipcMain.handle('diag:retest', async () => {
    nexusOnline = await nexusHealth();
    broadcast();
    return snapshot();
  });
  ipcMain.handle('chrome:toggle', async () => {
    const account = state.accounts.find((a) => a.id === state.activeAccountId);
    if (!account || !mainWindow) return snapshot();
    // Toggle by what is actually embedded, not by the wanted mode: if the
    // default says real Chrome but attach never happened/failed, a click
    // must open Chrome, not silently switch the wanted mode off.
    const turningOn = chromeEmbeddedId !== account.id;
    console.log('[nexbr] chrome toggle', { accountId: account.id, chromeEmbeddedId, turningOn });
    chromeModeOverride.set(account.id, turningOn);
    try {
      if (turningOn) {
        const ok = await attachRealChrome(account);
        if (ok) setExecStatus(isInjectionProvider(account.id) ? 'failed' : 'idle', isInjectionProvider(account.id) ? mt('真 Chrome 模式下 WebAgent 注入不生效，命令不会执行；点地球切回内置浏览器') : mt('真 Chrome 已嵌入，Google 登录用这个'));
        else chromeModeOverride.set(account.id, false);
      } else {
        detachRealChrome(account);
        setExecStatus('idle', mt('已切回内置浏览器'));
      }
    } catch (e) {
      console.error('[nexbr] chrome toggle failed:', e);
      setExecStatus('failed', mt('真 Chrome 嵌入失败：{0}', e instanceof Error ? e.message : String(e)));
    }
    broadcast();
    return snapshot();
  });
  ipcMain.handle('window:control', (_e, action: string) => {
    if (!mainWindow) return;
    if (action === 'minimize') mainWindow.minimize();
    else if (action === 'maximize') {
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      else mainWindow.maximize();
    } else if (action === 'close') mainWindow.close();
  });
  ipcMain.handle('provider:select', (_e, providerId: string) => {
    const slot = ensureProviderSlot(providerId);
    activateAccount(slot.id);
    return snapshot();
  });
  ipcMain.handle('account:select', (_e, accountId: string) => {
    activateAccount(accountId);
    return snapshot();
  });
  ipcMain.handle('account:addSlot', (_e, providerId: string) => {
    const maxIndex = Math.max(0, ...state.accounts.filter((a) => a.providerId === providerId).map((a) => a.slotIndex));
    const slot = newSlot(providerId, maxIndex + 1);
    state.accounts.push(slot);
    activateAccount(slot.id);
    return snapshot();
  });
  ipcMain.handle('account:cloneSlot', async (_e, accountId: string) => {
    const src = state.accounts.find((a) => a.id === accountId);
    if (!src) return { ok: false, error: mt('源槽位不存在'), snapshot: snapshot() };
    const maxIndex = Math.max(0, ...state.accounts.filter((a) => a.providerId === src.providerId).map((a) => a.slotIndex));
    const dst = newSlot(src.providerId, maxIndex + 1);
    dst.label = mt('{0} 副本', src.label).slice(0, 40);
    state.accounts.push(dst);
    saveState();
    try {
      await cloneSlotStorage(src, dst);
      activateAccount(dst.id);
      broadcast();
      return { ok: true, snapshot: snapshot() };
    } catch (err) {
      activateAccount(dst.id);
      return { ok: false, error: err instanceof Error ? err.message : String(err), snapshot: snapshot() };
    }
  });
  ipcMain.handle('account:removeSlot', (_e, accountId: string) => {
    const view = viewPool.get(accountId);
    if (view) {
      if (mainWindow && mainWindow.contentView.children.includes(view)) {
        mainWindow.contentView.removeChildView(view);
      }
      try {
        view.webContents.close();
      } catch {
        // already closed
      }
      viewPool.delete(accountId);
    }
    cleanupSlotRuntime(accountId);
    const removed = state.accounts.find((a) => a.id === accountId);
    state.accounts = state.accounts.filter((a) => a.id !== accountId);
    if (state.activeAccountId === accountId) {
      const next =
        state.accounts.find((a) => a.providerId === removed?.providerId) || state.accounts[0];
      if (next) activateAccount(next.id);
      else {
        state.activeAccountId = null;
        saveState();
        broadcast();
      }
    } else {
      saveState();
      broadcast();
    }
    return snapshot();
  });
  ipcMain.handle('account:updateLabel', (_e, accountId: string, label: string) => {
    const account = state.accounts.find((a) => a.id === accountId);
    if (account && label.trim()) account.label = label.trim().slice(0, 40);
    saveState();
    broadcast();
    return snapshot();
  });
  ipcMain.handle('provider:updateName', (_e, providerId: string, name: string) => {
    const provider = providerById(providerId);
    const trimmed = String(name || '').trim().slice(0, 30);
    if (provider && trimmed) {
      provider.name = trimmed;
      provider.shortName = trimmed;
      saveState();
      broadcast();
    }
    return snapshot();
  });
  ipcMain.handle('provider:addBuiltin', (_e, providerId: string) => {
    const existing = providerById(providerId);
    if (existing) {
      const slot = ensureProviderSlot(providerId);
      activateAccount(slot.id);
      return snapshot();
    }
    const template = ADDABLE_PROVIDERS.find((p) => p.id === providerId);
    if (!template) return snapshot();
    state.providers.push({ ...template });
    const slot = newSlot(providerId, 1);
    state.accounts.push(slot);
    activateAccount(slot.id);
    return snapshot();
  });
  ipcMain.handle('provider:addCustom', (_e, name: string, url: string) => {
    let normalized = String(url || '').trim();
    if (!/^https?:\/\//i.test(normalized)) normalized = `https://${normalized}`;
    const id = `custom-${Date.now().toString(36)}`;
    const provider = makeCustomProvider(id, String(name || mt('自定义')).trim().slice(0, 30) || mt('自定义'), normalized);
    state.providers.push(provider);
    void resolveFaviconDataUrl(normalized).then((icon) => {
      if (icon) { provider.icon = icon; saveState(); broadcast(); }
    }).catch(() => undefined);
    const slot = newSlot(id, 1);
    state.accounts.push(slot);
    activateAccount(slot.id);
    return snapshot();
  });
  ipcMain.handle('provider:removeCustom', (_e, providerId: string) => {
    const provider = providerById(providerId);
    if (!provider || provider.builtin) return snapshot();
    for (const account of state.accounts.filter((a) => a.providerId === providerId)) {
      const view = viewPool.get(account.id);
      if (view) {
        try {
          view.webContents.close();
        } catch {
          // already closed
        }
        viewPool.delete(account.id);
      }
      cleanupSlotRuntime(account.id);
    }
    state.accounts = state.accounts.filter((a) => a.providerId !== providerId);
    state.providers = state.providers.filter((p) => p.id !== providerId);
    const next = state.accounts[0];
    if (next) activateAccount(next.id);
    else {
      saveState();
      broadcast();
    }
    return snapshot();
  });
  ipcMain.handle('webview:nav', async (_e, action: string) => {
    const account = activeAccount();
    if (!account) return;
    const view = getOrCreateView(account);
    const wc = view.webContents;
    if (action === 'reload') {
      // Manual refresh keeps the unsent draft + scroll (restored on dom-ready).
      pendingUiRestore.add(account.id);
      await saveSlotUi(account.id);
      pendingUiRestore.add(account.id);
      try { wc.reload(); } catch { /* noop */ }
      return;
    }
    if (action === 'back') {
      if (wc.navigationHistory?.canGoBack()) wc.navigationHistory.goBack();
      else if ((wc as any).canGoBack?.()) (wc as any).goBack();
    } else if (action === 'forward') {
      if (wc.navigationHistory?.canGoForward()) wc.navigationHistory.goForward();
      else if ((wc as any).canGoForward?.()) (wc as any).goForward();
    } else if (action === 'reload') wc.reload();
    else if (action === 'home') {
      if (account.providerId === 'common') {
        void wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(COMMON_HTML));
      } else {
        const provider = providerById(account.providerId);
        if (provider) void wc.loadURL(provider.url);
      }
    }
  });
  ipcMain.on('shortcut:recording', (_e, v: boolean) => { shortcutRecording = Boolean(v); });
  ipcMain.handle('settings:update', (_e, patch: Partial<LiteSettings>) => {
    const prevWebAgent = state.settings.webagentEnabled;
    state.settings = { ...state.settings, ...patch };
    state.settings.sendDelay = Math.min(5, Math.max(0, Number(state.settings.sendDelay) || 0));
    state.settings.maxSteps = Math.min(100, Math.max(1, Math.round(Number(state.settings.maxSteps) || 4)));
    state.settings.promptTemplates = sanitizeTemplates(state.settings.promptTemplates);
    if (!['dark', 'light', 'system'].includes(state.settings.theme as string)) state.settings.theme = 'dark';
    if (patch.theme !== undefined && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(resolvedDark() ? '#0A0A0A' : '#FAFAFA');
    }
    if (patch.promptInjectEnabled !== undefined) {
      (state.settings as any).promptInjectConfigured = true;
    }
    saveState();
    // Live-apply WebAgent execution policy to already-injected pages so the
    // right-panel switches/sliders take effect without a page refresh.
    const waKeys = ['autoExecute', 'maxSteps', 'autoRetry', 'reviewSafeMode', 'silentMemory', 'desensitization', 'sendDelay', 'foldProcess', 'protocolReminder', 'workspaceDir', 'exclusiveMcpPath', 'skillsPath', 'language'] as const;
    if (waKeys.some((k) => patch[k] !== undefined)) {
      const cfg = {
        autoExecute: state.settings.autoExecute,
        maxSteps: state.settings.maxSteps,
        autoRetry: state.settings.autoRetry,
        reviewSafeMode: state.settings.reviewSafeMode,
        silentMemory: state.settings.silentMemory,
        desensitization: state.settings.desensitization,
        sendDelay: state.settings.sendDelay,
        foldProcess: state.settings.foldProcess,
        protocolReminder: state.settings.protocolReminder,
        workspaceDir: state.settings.workspaceDir,
        exclusiveMcpPath: state.settings.exclusiveMcpPath,
        skillsPath: state.settings.skillsPath,
        language: state.settings.language === 'system' ? (resolvedLang() === 'zh' ? 'zh-CN' : 'en-US') : state.settings.language
      };
      const js = `try{window.__nexbrApplyWebAgentConfig&&window.__nexbrApplyWebAgentConfig(${JSON.stringify(cfg)});window.__nexbrResetScan&&window.__nexbrResetScan();}catch(e){}`;
      for (const view of viewPool.values()) {
        if (!view.webContents.isDestroyed()) void view.webContents.executeJavaScript(js).catch(() => undefined);
      }
    }
    if (patch.defaultRealBrowser !== undefined) {
      chromeModeOverride.clear();
      const account = activeAccount();
      if (account) applyChromeMode(account);
    }
    if (patch.webagentEnabled !== undefined && patch.webagentEnabled !== prevWebAgent) {
      if (patch.webagentEnabled) {
        setExecStatus('idle', mt('WebAgent 已开启'));
        const account = activeAccount();
        const view = account ? viewPool.get(account.id) : undefined;
        if (account && view) injectIntoView(account, view);
      } else {
        setExecStatus('idle', mt('WebAgent 已关闭（刷新网页后完全停用）'));
      }
    }
    broadcast();
    return snapshot();
  });
  ipcMain.handle('webagent:injectPrompt', async (_e, templateId?: string) => {
    if (!state.settings.promptInjectEnabled) {
      setExecStatus('failed', mt('提示词注入已关闭'));
      return { ok: false, error: mt('提示词注入已关闭') };
    }
    const active = activeAccount();
    const activeView = active ? viewPool.get(active.id) : undefined;
    const convUrl = activeView && !activeView.webContents.isDestroyed() ? activeView.webContents.getURL() : '';
    const convPath = (() => { try { return new URL(convUrl).pathname.replace(/\/+$/, ''); } catch { return ''; } })();
    const isNewConv = convPath.split('/').filter(Boolean).length <= 1 || /\/(chat|app|new)$/.test(convPath);
    if (active && !templateId && !isNewConv && protocolSentFor.get(active.id) === convUrl) {
      setExecStatus('done', mt('协议已在本对话注入，未重复发送'));
      return { ok: true };
    }
    const res = await injectPromptToActive(await buildWebAgentPromptFor(templateId), true);
    const ok = res.ok;
    if (ok && active && convUrl) protocolSentFor.set(active.id, convUrl);
    if (ok) lastInjectOkAt = Date.now();
    if (ok) setExecStatus('done', mt('提示词已发送'));
    else if (Date.now() - lastInjectOkAt > 8000) setExecStatus('failed', mt('提示词注入失败（{0}）', res.error || mt('未知原因')));
    return ok ? { ok: true } : { ok: false, error: res.error || mt('发送失败') };
  });

  // WebAgent host bridge (whitelist: loopback Nexus 8787/18080 only).
  ipcMain.handle(
    'webagent:fetchBridge',
    async (
      _e,
      payload: { url: string; method: string; headers?: Record<string, string>; body?: string | null; timeout?: number }
    ) => {
      const url = new URL(String(payload?.url || ''));
      const allowed =
        url.protocol === 'http:' &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
        ['8787', '18080'].includes(url.port) &&
        !url.username &&
        !url.password;
      if (!allowed) throw new Error('Only local Nexus endpoints (127.0.0.1/localhost ports 8787, 18080) are allowed');
      const method = String(payload.method || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'POST') throw new Error('Unsupported method');
      const timeout = Math.max(1000, Math.min(Number(payload.timeout) || 35000, 60000));
      const forwarded = await new Promise<{ status: number; statusText: string; responseText: string }>((resolve, reject) => {
        const req = http.request(url, { method, headers: payload.headers || {}, timeout }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode || 500,
              statusText: res.statusMessage || '',
              responseText: Buffer.concat(chunks).toString('utf8')
            })
          );
        });
        req.on('timeout', () => req.destroy(new Error('Request timed out')));
        req.on('error', reject);
        if (method === 'POST' && payload.body) req.write(payload.body);
        req.end();
      });
      return forwarded;
    }
  );
  ipcMain.on('webagent:reportExec', (e, payload: { state?: string; tool?: string; argsSummary?: string; resultSummary?: string }) => {
    const s = String(payload?.state || 'idle') as ExecStatus['state'];
    const accountId = accountIdForWebContents(e.sender) || state.activeAccountId;
    const tool = String(payload?.tool || '');
    if (tool && (s === 'running' || s === 'done' || s === 'failed')) {
      updateLatestExecCard(accountId, tool, {
        state: s,
        argsSummary: String(payload?.argsSummary || '').slice(0, 400) || undefined,
        resultSummary: String(payload?.resultSummary || '').slice(0, 400)
      });
    }
    setSlotExec(accountId, s, tool);
  });
  ipcMain.handle('webagent:confirmExec', async (e, payload: { tool?: string; argsSummary?: string; reason?: string }) => {
    const accountId = accountIdForWebContents(e.sender) || state.activeAccountId;
    return requestExecConfirm(accountId, String(payload?.tool || ''), String(payload?.argsSummary || ''), payload?.reason);
  });
  ipcMain.handle('webagent:clearExecCards', () => {
    execCards = execCards.filter((c) => c.state === 'confirm' || c.state === 'running');
    broadcast();
  });
  ipcMain.handle('webagent:respondConfirm', (_e, id: string, approved: boolean) => {
    const info = pendingConfirmInfo.get(id);
    pendingConfirmInfo.delete(id);
    upsertExecCard({ id, state: approved ? 'running' : 'rejected', resultSummary: approved ? '' : mt('已拒绝') });
    if (info?.accountId) {
      setSlotExec(info.accountId, approved ? 'running' : 'failed', info.tool || mt('已拒绝危险操作'), { notify: false });
    }
    const resolve = pendingConfirms.get(id);
    if (resolve) {
      pendingConfirms.delete(id);
      resolve(Boolean(approved));
    }
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    state = loadState();
    backfillCustomProviderIcons();
    registerIpc();
    createWindow();
    setTimeout(() => commonLayer.prewarm(), 2000);
    const _active = activeAccount();
    if (_active) activateAccount(_active.id);
    nativeTheme.on('updated', () => {
      if (state.settings.theme === 'system' && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setBackgroundColor(resolvedDark() ? '#0A0A0A' : '#FAFAFA');
      }
      broadcast();
    });
    bridgeServer = startBridgeServer(BRIDGE_PORT, {
      getSnapshot: snapshot,
      injectPrompt: injectPromptToActive,
      listMemories: (q) => nexusListMemories(q),
      upsertMemory: (body) => nexusUpsertMemory(body),
      onStatus: (status) => {
        bridgeStatus = status;
        broadcast();
      }
    });
    const pollNexus = async () => {
      const [online, core] = await Promise.all([
        nexusHealth(),
        new Promise<boolean>((resolve) => {
          const req = http.get('http://127.0.0.1:18080/', { timeout: 3000 }, (res) => {
            res.resume();
            resolve((res.statusCode || 500) < 500);
          });
          req.on('timeout', () => { req.destroy(); resolve(false); });
          req.on('error', () => resolve(false));
        })
      ]);
      if (online !== nexusOnline || core !== coreOnline) {
        nexusOnline = online;
        coreOnline = core;
        broadcast();
      }
      // Throttled polling with offline backoff; startup never blocks on Nexus.
      setTimeout(() => void pollNexus(), online ? 15_000 : 30_000);
    };
    void pollNexus();
  });

  app.on('before-quit', () => {
    persistWindowState();
    chromeHost.killAllSync();
    bridgeServer?.close();
    saveState();
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

