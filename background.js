// WebAgent - background service worker
// The only network access here is a proxy to the local Nexus bridge on loopback.
chrome.runtime.onInstalled.addListener(() => {
  chrome.action.setBadgeText({ text: '' });
});

// Clicking the toolbar icon toggles the in-page WebAgent panel on the active tab.
chrome.action.onClicked.addListener((tab) => {
  if (tab && tab.id) {
    chrome.tabs.sendMessage(tab.id, { action: 'NX_TOGGLE_PANEL' }).catch(() => {});
  }
});

// Loopback only: Nexus MCP gateway (8787) and Nexus Core (18080, health fallback).
const TRUSTED_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const TRUSTED_PORTS = new Set(['8787', '18080']);
const EXTENSION_VERSION = chrome.runtime.getManifest().version;

function localBridgeUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'http:' && TRUSTED_HOSTS.has(url.hostname) &&
      TRUSTED_PORTS.has(url.port) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!request || sender.id !== chrome.runtime.id) return false;

  if (request.action === 'fetch_bridge') {
    const url = localBridgeUrl(request.url);
    if (!url) {
      sendResponse({ success: false, error: 'Only local Nexus endpoints (127.0.0.1/localhost ports 8787, 18080) are allowed' });
      return false;
    }
    const method = String(request.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      sendResponse({ success: false, error: 'Unsupported method' });
      return false;
    }
    const timeout = Math.max(1000, Math.min(Number(request.timeout) || 35000, 60000));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    const extraHeaders = request.headers && typeof request.headers === 'object' &&
      !Array.isArray(request.headers) ? request.headers : {};
    const headers = Object.assign({}, extraHeaders, { 'X-WebAgent-Version': EXTENSION_VERSION });
    const options = { method, headers, signal: controller.signal, credentials: 'omit' };
    if (request.body !== undefined && request.body !== null && method === 'POST') {
      options.body = typeof request.body === 'string' ? request.body : JSON.stringify(request.body);
    }
    fetch(url.href, options)
      .then(async res => {
        clearTimeout(timer);
        const responseText = await res.text();
        sendResponse({ success: true, status: res.status, statusText: res.statusText,
          responseText, response: responseText });
      })
      .catch(err => {
        clearTimeout(timer);
        sendResponse({ success: false, error: err && err.name === 'AbortError'
          ? 'Request timed out' : 'Local request failed' });
      });
    return true; // async response
  }

  if (request.action === 'update_badge') {
    chrome.action.setBadgeText({ text: '' });
    sendResponse({ success: true });
  }
  return false;
});
