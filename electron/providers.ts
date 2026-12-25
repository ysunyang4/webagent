import type { ProviderConfig } from '../src/types';

// Nex Lite providers: name + URL + prompt-injection selectors only.
// No rate-limit rules, no relay/handoff logic.
export const DEFAULT_PROVIDERS: ProviderConfig[] = [
  {
    // Internal common layer: a local page (data URL) that injects into
    // the selected provider's account views; see electron/commonLayer.ts.
    id: 'common',
    name: '公共层',
    shortName: '公共层',
    url: 'about:blank',
    builtin: true,
    inputSelectors: ['textarea'],
    sendSelectors: ['button#send']
  },
  {
    id: 'gpt',
    name: 'ChatGPT',
    shortName: 'GPT',
    url: 'https://chatgpt.com/',
    builtin: true,
    inputSelectors: [
      '#prompt-textarea',
      'div[contenteditable="true"][id="prompt-textarea"]',
      'textarea[data-id="root"]'
    ],
    sendSelectors: ['button[data-testid="send-button"]', 'button[aria-label*="Send"]', 'button[aria-label*="发送"]']
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    shortName: 'DeepSeek',
    url: 'https://chat.deepseek.com/',
    builtin: true,
    inputSelectors: ['textarea#chat-input', 'textarea', 'div[contenteditable="true"]'],
    sendSelectors: ['div[role="button"].ds-button--primary.ds-button--circle', 'div[role="button"][aria-label*="发送"]', 'div[role="button"][aria-label*="Send"]']
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    shortName: 'Gemini',
    url: 'https://gemini.google.com/app',
    builtin: true,
    inputSelectors: [
      'rich-textarea .ql-editor',
      '.ql-editor[contenteditable="true"]',
      'div[contenteditable="true"][role="textbox"]'
    ],
    sendSelectors: ['button[aria-label*="Send"]', 'button[aria-label*="发送"]', 'button.send-button']
  },
  {
    id: 'github',
    name: 'GitHub',
    shortName: 'GitHub',
    url: 'https://github.com/',
    builtin: true,
    inputSelectors: ['textarea', 'input[type="text"]'],
    sendSelectors: ['button[type="submit"]']
  },
];


export function makeCustomProvider(id: string, name: string, url: string): ProviderConfig {
  return {
    id,
    name,
    shortName: name,
    url,
    builtin: false,
    inputSelectors: ['textarea', 'div[contenteditable="true"]'],
    sendSelectors: ['button[type="submit"]']
  };
}

const generic = (id: string, name: string, url: string, injectSupported = true): ProviderConfig => ({
  id, name, shortName: name, url, builtin: false, injectSupported,
  inputSelectors: ['textarea', 'div[contenteditable="true"]', '#prompt-textarea', '.ql-editor'],
  sendSelectors: ['button[type="submit"]', 'button[aria-label*="Send"]', 'button[aria-label*="发送"]']
});

// WebAgent-supported platforms that can be added from settings.
export const ADDABLE_PROVIDERS: ProviderConfig[] = [
  {
    id: 'claude',
    name: 'Claude',
    shortName: 'Claude',
    url: 'https://claude.ai/new',
    builtin: false,
    injectSupported: false, // Claude uses MCP directly, content.js has no Claude adapter
    inputSelectors: [
      'div.ProseMirror[contenteditable="true"]',
      'div[contenteditable="true"][enterkeyhint="enter"]',
      'fieldset div[contenteditable="true"]'
    ],
    sendSelectors: ['button[aria-label="Send Message"]', 'button[aria-label*="Send"]', 'button[aria-label*="发送"]']
  },

  generic('aistudio', 'AI Studio', 'https://aistudio.google.com/'),
  generic('kimi', 'Kimi', 'https://kimi.moonshot.cn/'),
  generic('qwen', '通义千问', 'https://chat.qwen.ai/'),
  generic('doubao', '豆包', 'https://www.doubao.com/chat/'),
  generic('duck', 'Duck.ai', 'https://duck.ai/'),
  generic('zai', 'Z.ai', 'https://chat.z.ai/'),
];

