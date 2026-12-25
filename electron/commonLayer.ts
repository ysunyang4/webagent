// Internal common layer ("公共层"): one shared page inside Nexbr.
// Input typed there is injected into the selected provider's logged-in
// web-AI account view (same-provider accounts rotate; the sticky
// account receives only the newest message, a rotated account receives
// the full context), and the reply streams back to the common page.
// The whole loop stays inside the local app -- no external API.
// @ts-nocheck -- ported from the field-tested JS implementation.
export interface CommonLayerDeps {
  accounts: () => any[];
  getOrCreateView: (account: any) => any;
}
export const COMMON_HTML = '<!doctype html><html lang=zh><head><meta charset=utf-8><title>公共层</title>\n<style>body{font-family:sans-serif;margin:0;display:flex;flex-direction:column;height:100vh}#log{flex:1;overflow:auto;padding:16px}.msg{white-space:pre-wrap;margin:8px 0;padding:8px;border-radius:8px;position:relative}.u{background:#eff6ff;color:#1e40af}.a{background:#f9fafb}.ops{margin-top:6px;display:flex;gap:6px}.ops button{padding:2px 8px;font-size:12px;cursor:pointer}#bar{display:flex;gap:8px;padding:12px;border-top:1px solid #ddd}textarea{flex:1;height:60px}select,button{padding:8px}</style></head>\n<body><div id=log></div><div id=bar>\n<select id=model><option value=gpt>ChatGPT</option><option value=deepseek>DeepSeek</option><option value=gemini>Gemini</option><option value=qwen>通义千问</option><option value=claude>Claude</option></select>\n<textarea id=input placeholder="输入消息，回车发送，Shift+Enter换行"></textarea>\n<button id=export>导出txt</button><button id=clear>清空</button><button id=send>发送</button></div>\n<script>\nlet msgs=[],waitEl=null,busy=false;const log=document.getElementById(\'log\'),input=document.getElementById(\'input\');\nfunction render(){log.innerHTML=\'\';msgs.forEach(function(m,i){const d=document.createElement(\'div\');d.className=\'msg \'+(m.role===\'user\'?\'u\':\'a\');const t=document.createElement(\'div\');t.textContent=(m.role===\'user\'?\'你：\':\'\')+m.content;d.appendChild(t);const ops=document.createElement(\'div\');ops.className=\'ops\';const cp=document.createElement(\'button\');cp.textContent=\'复制\';cp.onclick=function(){navigator.clipboard.writeText(m.content);cp.textContent=\'已复制\';setTimeout(function(){cp.textContent=\'复制\'},1000)};const del=document.createElement(\'button\');del.textContent=\'删除\';del.onclick=function(){msgs.splice(i,1);render()};ops.appendChild(cp);ops.appendChild(del);d.appendChild(ops);log.appendChild(d)});if(waitEl)log.appendChild(waitEl);log.scrollTop=log.scrollHeight}\nif(window.__nexusWorkbenchBridge&&window.__nexusWorkbenchBridge.onCommonPartial){window.__nexusWorkbenchBridge.onCommonPartial(function(p){if(waitEl&&p&&p.text){waitEl.textContent=p.text;log.scrollTop=log.scrollHeight}})}\ndocument.getElementById(\'export\').onclick=async function(){if(!msgs.length)return;const now=new Date(),pad=function(n){return String(n).padStart(2,\'0\')},NL=String.fromCharCode(10);const name=\'公共层对话-\'+now.getFullYear()+pad(now.getMonth()+1)+pad(now.getDate())+\'-\'+pad(now.getHours())+pad(now.getMinutes())+pad(now.getSeconds())+\'.txt\';const text=\'公共层对话导出 \'+now.toLocaleString()+NL+\'模型：\'+document.getElementById(\'model\').value+NL+NL+msgs.map(function(m){return (m.role===\'user\'?\'你：\':\'AI：\')+NL+m.content}).join(NL+NL+\'---\'+NL+NL)+NL;try{const r=await window.__nexusWorkbenchBridge.commonExport(name,text);if(r&&r.ok)alert(\'已导出：\'+r.path)}catch(e){alert(\'导出失败：\'+e.message)}};\ndocument.getElementById(\'clear\').onclick=function(){if(busy)return;msgs=[];render()};\nasync function send(){if(busy)return;const t=input.value.trim();if(!t)return;busy=true;msgs.push({role:\'user\',content:t});input.value=\'\';waitEl=document.createElement(\'div\');waitEl.className=\'msg a\';waitEl.textContent=\'等待回复…\';render();try{const r=await window.__nexusWorkbenchBridge.commonChat(document.getElementById(\'model\').value,msgs);const a=r&&r.ok?r.text:(\'错误：\'+(r&&r.error||\'未知\'));msgs.push({role:\'assistant\',content:a})}catch(e){msgs.push({role:\'assistant\',content:\'错误：\'+e.message})}waitEl=null;busy=false;render()}\ndocument.getElementById(\'send\').onclick=send;\ninput.addEventListener(\'keydown\',function(e){if(e.key===\'Enter\'&&!e.shiftKey&&!e.isComposing){e.preventDefault();send()}});\n</script></body></html>';
export function createCommonLayer(deps: CommonLayerDeps) {
  const commonRoundRobin = new Map();
  const commonSession = new Map(); // providerId -> {accountId, syncedLen} last successful account + msgs length incl. its reply
  const commonBusy = new Set();
  const commonPending = new Map(); // reqId -> {resolve, sender, t0, firstAt, partial}
  const commonAgentReady = new Set(); // webContents.id with resident agent
  const commonConsoleHooked = new Set(); // webContents.id with console listener
  let commonReqSeq = 0;
  function commonLog(stage, providerId, accountId, ms, extra) {
      const line = new Date().toISOString() + ' [common] ' + stage + ' ' + providerId + ' ' + accountId + ' ' + Math.round(ms) + 'ms ' + (extra || '');
      console.log(line);
  }
  function commonWithTimeout(promise, ms, label) {
      return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error(label + ' timeout ' + ms + 'ms')), ms))]);
  }
  // Resident agent: injected once, survives SPA navigation. Emits
  // __COMMON__{json} console lines: partial (incremental), done, error.
  function commonAgentScript(providerId) {
      return `(() => {
        if (window.__commonAgent) return 'already';
        const pid = ${JSON.stringify(providerId)};
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        const cleanReply = t => {
          let x = String(t||'');
          x = x.split(/\n\s*(?:\u6700\u65b0\u4e00\u6761\u56de\u590d|Latest reply)\b/)[0];
          x = x.split(/\n\s*(?:\u8be2\u95ee ChatGPT|Ask ChatGPT)\s*$/)[0];
          const ui = /^(?:\u6700\u65b0\u4e00\u6761\u56de\u590d|\u601d\u8003(?:\u4e2d)?\u2026?|\u5df2\u601d\u8003.*|Thinking\u2026?|Thought for .*|\u8be2\u95ee ChatGPT|Ask ChatGPT|ChatGPT \u53ef\u80fd\u4f1a\u51fa\u9519.*|ChatGPT can make mistakes.*|\u5bf9\u4f60\u6709\u5e2e\u52a9\u5417.*)$/;
          const lines = x.split('\n');
          while (lines.length && (!lines[lines.length-1].trim() || ui.test(lines[lines.length-1].trim()))) lines.pop();
          return lines.join('\n').trim();
        };
        const A = {
          gpt: {
            input: () => [...document.querySelectorAll(".ProseMirror")].find(e => e.getBoundingClientRect().height > 0) || document.querySelector("#prompt-textarea"),
            send: () => document.querySelector("button[data-testid='send-button']"),
            generating: () => !!document.querySelector("button[data-testid='stop-button']"),
            count: () => ((document.body.innerText||"").match(/ChatGPT \\u8bf4\\uff1a|ChatGPT said:/g)||[]).length,
            reply: () => {
              const els = document.querySelectorAll("[data-message-author-role='assistant']");
              if (els.length) return (els[els.length-1].innerText||"").trim();
              const t=document.body.innerText||""; const parts=t.split(/ChatGPT \\u8bf4\\uff1a|ChatGPT said:/);
              return parts.length<2?"":parts[parts.length-1].split(/ChatGPT \\u53ef\\u80fd\\u4f1a\\u51fa\\u9519|ChatGPT can make mistakes/)[0].trim();
            }
          },
          deepseek: {
            input: () => document.querySelector("textarea#chat-input") || document.querySelector("textarea[placeholder]"),
            send: () => document.querySelector("div[role='button'][aria-disabled='false'].ds-icon-button") || [...document.querySelectorAll("div[role='button']")].pop(),
            generating: () => !!document.querySelector("[aria-label*='\\u505c\\u6b62'],[aria-label*='Stop' i]"),
            count: () => document.querySelectorAll(".ds-markdown").length,
            reply: () => { const els=document.querySelectorAll(".ds-markdown"); return els.length?(els[els.length-1].innerText||"").trim():""; }
          },
          gemini: {
            input: () => document.querySelector('rich-textarea div.ql-editor[contenteditable="true"]') || document.querySelector('div[contenteditable="true"][role="textbox"]'),
            send: () => document.querySelector("button.send-button:not(.stop)") || document.querySelector('button[aria-label*="Send" i]'),
            generating: () => !!document.querySelector("button.stop,button[aria-label*='Stop' i]"),
            count: () => document.querySelectorAll("model-response").length,
            reply: () => { const els=document.querySelectorAll("model-response, message-content"); return els.length?(els[els.length-1].innerText||"").trim():""; }
          }        ,
          qwen: {
            input: () => document.querySelector("textarea") || document.querySelector('div[contenteditable="true"]'),
            send: () => document.querySelector("button[type='submit']") || document.querySelector("[class*='send'] button") || [...document.querySelectorAll("button")].filter(b=>!b.disabled).pop(),
            generating: () => !!document.querySelector("[class*='stop'],button[aria-label*='Stop' i]"),
            count: () => document.querySelectorAll("[class*='message'],[class*='response']").length,
            reply: () => { const els=document.querySelectorAll("[class*='markdown'],[class*='message-content'],[class*='response']"); return els.length?(els[els.length-1].innerText||"").trim():""; }
          },
          claude: {
            input: () => [...document.querySelectorAll("div.ProseMirror[contenteditable='true']")].find(e => e.getBoundingClientRect().height > 0) || document.querySelector("div[contenteditable='true']"),
            send: () => document.querySelector("button[aria-label*='Send' i]") || document.querySelector("button[type='submit']"),
            generating: () => !!document.querySelector("button[aria-label*='Stop' i]"),
            count: () => document.querySelectorAll("[data-testid='assistant-message'],.font-claude-message").length,
            reply: () => { const els=document.querySelectorAll("[data-testid='assistant-message'],.font-claude-message"); return els.length?(els[els.length-1].innerText||"").trim():""; }
          }
        }[pid];
        const emit = (reqId, type, text) => console.log('__COMMON__' + JSON.stringify({ reqId, type, text: text || '' }));
        window.__commonAgent = { pid, busy: false };
        window.__commonSend = async (reqId, prompt) => {
          const t0 = performance.now();
          if (!A) { emit(reqId, 'error', 'unsupported provider ' + pid); return { ok:false }; }
          if (window.__commonAgent.busy) { emit(reqId, 'error', 'agent busy'); return { ok:false }; }
          window.__commonAgent.busy = true;
          try {
            const baseline = cleanReply(A.reply()), baseCount = A.count();
            let input = A.input();
            for (let i=0; !input && i<50; i++) { await sleep(200); input = A.input(); }
            if (!input) { emit(reqId, 'error', 'input not found ' + location.href); return { ok:false }; }
            input.focus();
            if (input.isContentEditable) {
              const sel=getSelection(), range=document.createRange();
              range.selectNodeContents(input); sel.removeAllRanges(); sel.addRange(range);
              document.execCommand("insertText", false, prompt);
              input.dispatchEvent(new InputEvent("input",{bubbles:true,inputType:"insertText",data:prompt}));
            } else {
              const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")?.set;
              if (setter) setter.call(input,prompt); else input.value=prompt;
              input.dispatchEvent(new Event("input",{bubbles:true}));
              input.dispatchEvent(new Event("change",{bubbles:true}));
            }
            let btn=null;
            for (let i=0; i<25; i++) { btn=A.send(); if (btn && !btn.disabled) break; await sleep(100); }
            if (btn && !btn.disabled) btn.click();
            else input.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));
            const ack = { ok:true, fillMs: Math.round(performance.now()-t0) };
            // Watch reply incrementally; emit partial on change, done when
            // stable and not generating. Observer + slow fallback tick.
            let last='', lastChange=Date.now(), finished=false;
            const check = () => {
              if (finished) return;
              const cur = cleanReply(A.reply());
              const isNew = cur && (cur !== baseline || A.count() > baseCount);
              if (isNew && cur !== last) { last = cur; lastChange = Date.now(); emit(reqId, 'partial', cur); }
              const stableMs = Date.now() - lastChange;
              if (last && ((stableMs > 1200 && !A.generating()) || stableMs > 3000)) {
                finished = true; cleanup(); emit(reqId, 'done', last);
              }
            };
            const obs = new MutationObserver(() => { clearTimeout(obs._t); obs._t = setTimeout(check, 120); });
            obs.observe(document.body, { childList:true, subtree:true, characterData:true });
            const tick = setInterval(check, 500);
            const deadline = setTimeout(() => {
              if (finished) return; finished = true; cleanup();
              emit(reqId, last ? 'done' : 'error', last || 'reply timeout');
            }, 170000);
            const cleanup = () => { obs.disconnect(); clearInterval(tick); clearTimeout(deadline); window.__commonAgent.busy = false; };
            return ack;
          } catch (e) {
            window.__commonAgent.busy = false;
            emit(reqId, 'error', String(e && e.message || e));
            return { ok:false };
          }
        };
        return 'installed';
      })()`;
  }
  function commonHookConsole(account, view) {
      const wc = view.webContents;
      if (commonConsoleHooked.has(wc.id)) return;
      commonConsoleHooked.add(wc.id);
      wc.on('console-message', (_e, _level, message) => {
          if (typeof message !== 'string' || !message.startsWith('__COMMON__')) return;
          let p; try { p = JSON.parse(message.slice(10)); } catch { return; }
          const pend = commonPending.get(p.reqId);
          if (!pend) return;
          if (p.type === 'partial') {
              if (!pend.firstAt) { pend.firstAt = Date.now(); commonLog('first-partial', pend.providerId, pend.accountId, pend.firstAt - pend.t0); }
              pend.partial = p.text;
              try { if (pend.sender && !pend.sender.isDestroyed()) pend.sender.send('common:partial', { reqId: p.reqId, text: p.text }); } catch { /* sender gone */ }
          } else if (p.type === 'done') {
              commonPending.delete(p.reqId);
              commonLog('done', pend.providerId, pend.accountId, Date.now() - pend.t0, 'chars=' + (p.text || '').length);
              pend.resolve({ ok: true, text: p.text, accountId: pend.accountId });
          } else if (p.type === 'error') {
              commonPending.delete(p.reqId);
              commonLog('error', pend.providerId, pend.accountId, Date.now() - pend.t0, String(p.text).slice(0, 120));
              pend.resolve({ ok: false, error: p.text, sent: pend.sent });
          }
      });
      wc.on('did-navigate', () => commonAgentReady.delete(wc.id)); // full reload kills agent; SPA nav does not
  }
  async function commonEnsureAgent(account, view) {
      const wc = view.webContents;
      try { wc.setBackgroundThrottling(false); } catch {}
      commonHookConsole(account, view);
      if (commonAgentReady.has(wc.id)) return 0;
      const t0 = Date.now();
      await commonWithTimeout(wc.executeJavaScript(commonAgentScript(account.providerId)), 10000, 'agent-inject');
      commonAgentReady.add(wc.id);
      return Date.now() - t0;
  }
  // Prewarm: create + load first account view per provider and install the
  // agent ahead of first use, so the first message skips cold start.
  function commonPrewarm() {
      for (const pid of ['gpt', 'deepseek', 'gemini', 'qwen', 'claude']) {
          const account = (deps.accounts() || []).find(a => a.providerId === pid);
          if (!account) continue;
          try {
              const view = deps.getOrCreateView(account);
              const wc = view.webContents;
              const install = () => { void commonEnsureAgent(account, view).then(ms => commonLog('prewarm', pid, account.id, ms)).catch(() => {}); };
              if (wc.isLoading()) wc.once('did-finish-load', install); else install();
          } catch { /* prewarm is best-effort */ }
      }
  }
  async function commonChat(providerId, messages, sender) {
      const t0 = Date.now();
      const accounts = deps.accounts().filter(a => a.providerId === providerId);
      if (!accounts.length) return { ok:false, error:"no account for "+providerId };
      const msgs = messages || [];
      const last = msgs[msgs.length - 1] || {};
      // Sticky session: same account already holds the history in its web
      // conversation, so send ONLY the newest user message. Full context is
      // packed only when rotating to a different account (busy/failure/new
      // provider) or when the local history diverged (delete/clear/switch:
      // length is not exactly syncedLen + 1 new user message).
      const sess = commonSession.get(providerId);
      const latestPrompt = String(last.content || '');
      const fullPrompt = msgs.length <= 1 ? latestPrompt
          : '以下是此前完整对话上下文，请基于此继续，只回答最后一条用户消息：\n'
            + msgs.map(m => (m.role === 'assistant' ? 'assistant' : 'user') + ': ' + (m.content || '')).join('\n');
      const canLatest = !!(sess && last.role === 'user' && msgs.length === sess.syncedLen + 1);
      // Candidate order: sticky account first, then the rest (rotation).
      // No session yet: round-robin starting point for first pick.
      let order;
      if (sess && accounts.some(a => a.id === sess.accountId)) {
          order = accounts.slice().sort((a, b) => (a.id === sess.accountId ? -1 : b.id === sess.accountId ? 1 : 0));
      } else {
          const idx = commonRoundRobin.get(providerId) || 0;
          order = accounts.map((_, i) => accounts[(idx + i) % accounts.length]);
          commonRoundRobin.set(providerId, idx + 1);
      }
      for (let tried=0; tried<order.length; tried++) {
          const account = order[tried];
          if (commonBusy.has(account.id)) continue;
          const useLatest = canLatest && account.id === sess.accountId;
          const prompt = useLatest ? latestPrompt : fullPrompt;
          commonBusy.add(account.id);
          try {
              const view = deps.getOrCreateView(account);
              commonLog('view', providerId, account.id, Date.now() - t0, view.webContents.isLoading() ? 'loading' : 'ready');
              for (let w=0; w<25 && view.webContents.isLoading(); w++) await new Promise(r => setTimeout(r, 200));
              const agentMs = await commonEnsureAgent(account, view);
              if (agentMs) commonLog('agent-inject', providerId, account.id, agentMs);
              const reqId = 'c' + (++commonReqSeq);
              const result = new Promise(resolve => {
                  commonPending.set(reqId, { resolve, sender, t0, firstAt: 0, partial: '', providerId, accountId: account.id, sent: false });
                  setTimeout(() => {
                      const pend = commonPending.get(reqId);
                      if (pend) { commonPending.delete(reqId); resolve({ ok: !!pend.partial, text: pend.partial, error: pend.partial ? undefined : 'reply timeout', sent: pend.sent }); }
                  }, 120000);
              });
              let ack;
              try {
                  ack = await commonWithTimeout(view.webContents.executeJavaScript(`window.__commonSend(${JSON.stringify(reqId)}, ${JSON.stringify(prompt)})`), 10000, 'ack');
              } catch (e) {
                  commonPending.delete(reqId);
                  commonAgentReady.delete(view.webContents.id);
                  throw e; // fast-fail: switch account, no minute-level wait
              }
              if (!ack || !ack.ok) {
                  commonPending.delete(reqId);
                  throw new Error('ack failed (agent busy/input not found)');
              }
              const pend = commonPending.get(reqId);
              if (pend) pend.sent = !!(ack && ack.ok);
              commonLog('sent', providerId, account.id, Date.now() - t0, 'fillMs=' + (ack && ack.fillMs) + ' mode=' + (useLatest ? 'latest' : 'full') + ' chars=' + prompt.length);
              const res = await result;
              if (res.ok) {
                  // +1 for the assistant reply the page is about to append.
                  commonSession.set(providerId, { accountId: account.id, syncedLen: msgs.length + 1 });
                  return res;
              }
              if (res.sent || tried === order.length-1) return res;
              // Not sent (input/agent failure): fall through to next account.
          } catch (e) {
              commonLog('exception', providerId, account.id, Date.now() - t0, String(e.message || e).slice(0, 120));
              if (tried === order.length-1) return { ok:false, error:String(e.message||e) };
          } finally { commonBusy.delete(account.id); }
      }
      return { ok:false, error:"all accounts busy" };
  }

  // ===== CDP SSE sentinel  =====
  // DOM scanning failed repeatedly; instead intercept the assistant SSE
  // stream in the page main world via CDP-registered script, extract nexus
  // tool blocks from the raw stream (user-prompt examples never appear in
  // the assistant stream), execute in main process via local Nexus, and
  return { chat: commonChat, prewarm: commonPrewarm };
}
