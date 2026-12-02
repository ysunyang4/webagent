# WebAgent Usage Guide

> For an illustrated walkthrough, see the [WebAgent blog tutorial](https://blog.ycu.de5.net/).

WebAgent watches the replies of a supported web AI chat for tool calls in `nexus` code blocks, sends each call to your local Nexus MCP gateway, and puts the real result back into the chat input. It is not an API client for any AI provider, and it can do nothing on your computer unless Nexus is running.

Supported sites: DeepSeek (`chat.deepseek.com`), Google Gemini (`gemini.google.com`), Google AI Studio (`aistudio.google.com`), Kimi (`kimi.ai`, `kimi.moonshot.cn`, `kimi.com`), Qwen (`chat.qwen.ai`, `tongyi.aliyun.com`), Z.ai (`chat.z.ai`, `zchat.z.ai`) and Duck.ai (`duck.ai` and the DuckDuckGo AI Chat pages). ChatGPT connects to Nexus directly through the MCP tunnel built into Nexus and does not use WebAgent.

## 1. Install

1. Install and start [Nexus](https://github.com/ysunyang4/Nexus). Authorize the folders you want the AI to work in. Start with read-only access and command execution disabled.
2. Download the release zip (or `git clone https://github.com/ysunyang4/webagent.git`) and unzip it.
3. Open `chrome://extensions/` (Edge: `edge://extensions/`), turn on **Developer mode**, click **Load unpacked** and pick the folder that contains `manifest.json`.
4. Open one of the supported sites and sign in. No API key is needed.

## 2. The panel

A small pill appears on the chat page. Click it (or the WebAgent toolbar icon) to show or hide the panel. Drag the pill to move it. There is no separate popup window; everything is in the panel.

The panel contains:

- **Status bar**: whether Nexus on `127.0.0.1:8787` is reachable, with the round-trip time.
- **First-time setup** (shown until you set it): your default workspace folder. Relative paths in file tool calls are resolved against it.
- **Nexus Exclusive MCP**: a path field and a checklist of tool groups. **Inject Selected MCP Protocols** puts instructions for the checked groups into the chat input.
- **Nexus Skills Center**: a skills path, a checklist of skill IDs you add, and **Inject Selected Skill Directives**. Below it, **Skills from Nexus** lists the enabled skills read from Nexus (`localbridge_skill_list`); click one to put its instructions into the chat input.
- **System & Project Commands**: buttons that put a ready-made tool call into the input (page snapshot, project memory, file list, Git tool discovery, process list). You still send it yourself.
- **Developer Mode**: puts the WebAgent protocol prompt into the chat input. Send it once at the start of a chat so the AI knows how to write tool calls.
- **Gear icon**: opens the Settings Center (section 4).

## 3. Running tool calls

When the AI writes a tool call, what happens depends on **Auto Intercept & Execute MCP Tool Calls** in the Settings Center.

**Auto-execute off (default).** A card appears in the lower right with:

- the tool name the AI asked for,
- **Runs as**: the MCP tool WebAgent will actually call. File, command, browser-open, adb and memory aliases run as `nexus_run_script`, which is code execution on your computer; the card says so.
- the arguments.

Click **Run** to execute it or **Reject** to drop it. After a run, the result is put into the chat input and sent after the delay set in the Settings Center.

**Auto-execute on.** Tool calls run without a click, and results are sent back automatically. Only turn this on for chats and folders you trust: anything the AI reads (web pages, files, tool output) can lead it to write tool calls. 2.0.7 turns auto-execute off once on upgrade.

In both modes Nexus's own project permissions (read-only / read-write, command execution on/off) still apply. Auto-execute is not a permission grant.

### Loop limits

- **Max Consecutive Steps Limit** (default 4, range 1–50): after that many automatic tool calls in a row, WebAgent pauses and asks the AI to summarize. Approving a call on the card resets the count.
- The same tool with the same arguments three times in a row pauses automatic runs.
- Five failures in a row stop automatic feedback for that tool.

## 4. Settings Center

**Language & Local Paths**
- Interface language: English, Simplified Chinese, Japanese, German.
- Default workspace folder, Exclusive MCP path, Skills path.

**Execution & Rate Limit Policies**
- **Data Desensitization** (on by default): masks API keys, tokens, passwords and home-folder paths in tool output before it goes into the chat. This is pattern-based and does not catch every secret; read results before sending.
- **Auto Intercept & Execute MCP Tool Calls** (off by default): see section 3.
- **Review Safe Mode** (on by default): tells the AI to add review comments rather than overwrite text.
- **Hide memory_set blocks in the chat** (off by default): when on, a `memory_set` code block is collapsed into a small badge after it runs.
- **Result Submission Delay Buffer** (1–6 s): wait before sending a result back, to avoid site rate limits.
- **Max Consecutive Steps Limit**: see section 3.
- **Auto Cooldown & Retry on Rate Limits**: when the site says you are sending too fast, wait and retry.

**Extensions & Advanced Settings**
- **Available MCP Tools**: the tools Nexus reports through `tools/list`. Click one to put a template into the input.
- **Custom Capture Prompt & Rules** and **Default Knowledge Tags**: these values are saved, but the current version does not use them yet.
- **Server URL**: default `http://127.0.0.1:8787`. Only `http://127.0.0.1` or `http://localhost` on port `8787` or `18080` is accepted. WebAgent has no token field and sends no token.

## 5. Local memory tools

`memory_set`, `memory_recall`, `memory_list`, `session_handoff`, `session_resume` and their `nexus_` forms are not Nexus tools. WebAgent implements them as a `nexus_run_script` Node script that reads and writes `~/.nexus/nexus-memory.db` on your computer. They only work when script execution is allowed in Nexus, and they need Node 22.5 or later (`node:sqlite`). The Run / Reject card shows this route.

## 6. Writing tool calls

A tool call is one JSON object in a `nexus` code block:

```nexus
{"tool":"nexus_project_info","arguments":{"projectId":"YOUR_PROJECT_ID"}}
```

Replace `YOUR_PROJECT_ID` with a real project ID from Nexus. If the AI does not know a tool name, it can call `nexus_discover_tools` first. When writing files, the whole file content goes into the string field the tool expects, escaped as JSON. Do not send truncated JSON or several calls in one block.

## 7. Troubleshooting

| Symptom | What to check |
| --- | --- |
| No pill on the page | The site must be one of the supported sites. Reload the extension in `chrome://extensions/`, then reload the chat page. |
| "Nexus (8787) not connected" | Start Nexus and check that its MCP gateway listens on `127.0.0.1:8787`. Check the Server URL in the Settings Center. |
| A tool call was detected but nothing ran | Auto-execute is off: click **Run** on the card in the lower right. |
| "Skills from Nexus" is empty | Nexus must be running and have enabled skills. A load error is shown as a message. |
| Memory tools fail | Script execution must be allowed in Nexus, and Node 22.5+ must be installed. |
| Automatic runs stopped | A loop limit was reached (section 3). Send a new message, or approve the next call on the card. |
| `open_url` refused | Only `http` and `https` URLs are opened. Supported on Windows, macOS and Linux. |

## 8. Security and privacy

- The extension only sends requests to local Nexus (`127.0.0.1` / `localhost`, ports `8787` and `18080`), using GET or POST and no cookies. Other addresses are refused.
- Tool results you send back into the chat go to that AI provider. Check them for passwords, keys and private data before sending.
- Settings are stored in the extension's own storage (`chrome.storage.local`), not in the website's storage.

[Back to README](README.md) · [Changelog](CHANGELOG.md)
