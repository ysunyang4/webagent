# WebAgent Usage Guide

> 💡 **Latest illustrated setup tutorial**: visit the [official WebAgent blog tutorial](https://blog.ycu.de5.net/) to learn how to quickly configure the local Nexus MCP and Skill library!

WebAgent forwards the tool calls proposed by a web AI to the local Nexus MCP, then fills the real results back into the AI chat's input box. It is not a DeepSeek/Gemini API client, and it cannot access local files on its own when Nexus is not running.

## 1. Preparation & Installation

1. Install and start [Nexus](https://github.com/ysunyang4/Nexus), register the directories you want to work with in its project management, and note the actual project ID. Installing this extension alone does not start Nexus.
2. Download this repository, or run:

```sh
git clone https://github.com/ysunyang4/webagent.git
```

3. In Chrome open `chrome://extensions/`, in Edge open `edge://extensions/`, enable Developer mode, and load the unpacked `webagent` folder. The selected directory must contain `manifest.json`, `content.js`, the helper scripts and `icons/`.
4. Sign in to [DeepSeek web](https://chat.deepseek.com/), [Gemini web](https://gemini.google.com/), the [Zhipu Experience Center / Qingyan](https://bigmodel.cn/trialcenter/modeltrial/text?modelCode=glm-5.3) or [Google AI Studio](https://aistudio.google.com/). No API key for the web AI is needed.
5. Click the WebAgent icon in the browser toolbar to open the extension popup.

## 2. Connection Settings

| Setting | What to enter |
| --- | --- |
| MCP service base URL | Default `http://127.0.0.1:8787` — enter the base URL without `/mcp`. Use the address of the actually running Nexus |
| Project ID | The actual ID registered in Nexus project management — not a directory name and not an example placeholder |
| Project directory | A directory already authorized in Nexus. This field does not create or register a project, and grants no file access |
| Bridge Token | Only when the MCP service requires authentication, enter its matching token; never substitute a management token or a web AI API key |
| Nexus management token | Only needed when changing project permissions; it comes from the local Nexus management settings, and can be entered manually or imported from a one-line text file containing only the token |

Click "Save configuration", then click "Test MCP handshake". When healthy, it shows MCP connected, the tool count and the live project permissions. After first-time setup, save a draft and refresh the AI page.

Connection limits: only HTTP loopback ports 8787, 18080 and 21888 are supported — no remote servers, HTTPS, URLs with embedded username/password, query or hash. The MCP base URL is configurable, but the **permission management API currently always uses `http://127.0.0.1:18080`**, so the local Nexus management service must be available on that port.

## 3. Choosing an Automation Mode

| Auto-run tools | Auto-send results | How it behaves |
| --- | --- | --- |
| Off | Off | You confirm each tool call the AI proposes; after the results are filled back, you send them manually |
| On | Off | Tools run automatically, but results are only filled back, for you to review before sending |
| Off | On | You confirm each tool call; once results are filled back, they are sent automatically |
| On | On | Tools run automatically, and the real tool feedback is sent automatically |

Both switches are off by default on first use; remember to save after changing them. Auto-run is not a permission grant: Nexus project permissions and approvals still apply.

**Note: when auto-send is on, any existing draft in the input box is sent together with the tool results.** Check the content first; turning the switch off, editing the draft, sending manually, or switching pages cancels a pending auto-send. If the send button is not ready, the extension waits a limited time only — it never falls back to Enter or retries repeatedly.

### Circuit Breaker

The extension popup and the page panel both have a "circuit breaker", on by default. When on, each user task may make at most **20** consecutive tool calls by default; the 21st is paused. Three consecutive calls with the same tool, arguments and returned results pause further identical calls, and 5 consecutive failures also pause — but the 5th error is still filled back. The same arguments with continuously changing results do not count as a stall.

Turning the breaker off disables all three kinds of auto-pause, including releasing an already-tripped state; history anti-replay, JSON format validation, manual approval, Nexus permissions and the per-call MCP timeout still apply, and **tools are never retried automatically**. Turning it off asks for confirmation, because calls may keep running and incur costs or side effects.

This switch is independent of auto-run and auto-send; remember to save after changing it. When a user turns it back on, a fresh 20-round budget starts. A short new task (such as "continue") also resets the budget; auto-filled or auto-sent feedback does not. After turning it off or back on, send an explicit task yourself — previously blocked calls are not replayed automatically.

## 4. Starting a Conversation

1. Confirm the current project and the permission query are healthy.
2. Click "Copy the enhanced collaboration protocol", paste it into the AI chat box yourself and send it manually; or use the page panel to fill the protocol into the input box. The auto-send switch will not send this initial protocol for you.
3. First ask the AI to only query the current project permissions — no file reads or writes, no commands. Example user message:

> Please first query the current project in the protocol via nexus_project_info, and report only the real accessMode and executionMode. Do not change permissions, read or write files, or run commands.

4. The AI outputs a `nexus` code block, and the extension recognizes the tool call. With auto-run off, it executes only when you click the confirmation card in the corner.
5. The real tool result is appended to the input box. With auto-send off, you review it and click the send button on the AI page.
6. Then give the concrete task, naming the target files inside the project, the allowed operations and the stop conditions. When the task is complete, the AI should stop calling tools and summarize, without treating old replies as new tasks.

## 5. File Permissions & Command Execution

- `accessMode=read-only`: project files are read-only; switching to read-only turns off command execution for that project.
- `accessMode=read-write`: project file read/write is allowed, but this does not imply command execution is enabled.
- `executionMode=disabled`: command execution is off — **this does not mean the files are read-only**.
- `executionMode=project-code`: project code execution is allowed. Enabling it requires files to be read-write.

To change them, in the extension popup enter the management token, choose the target permission, click "Apply file permissions" or "Apply command permissions", and confirm the project and impact shown in the confirmation dialog. If the project ID has changed, save the configuration first. The extension reads the server state to verify the change; the web AI has no authority to perform this step for you.

Project commands are not an OS-level sandbox, and processes can still cause side effects outside the project. Do not allow unverified deletions, credential reads or system commands just because a switch is on; never paste any token into an AI chat.

## 6. Output Format for Long Code

A tool call must be one complete JSON object, with only `tool` and `arguments` matching the actual tool schema; confirm tool names and fields with the discovery tools first. Below is a read-only format example only — `YOUR_PROJECT_ID` must be replaced with the actually configured project ID:

```nexus
{"tool":"nexus_project_info","arguments":{"projectId":"YOUR_PROJECT_ID"}}
```

When writing files, the complete source must be placed inside the string field the schema specifies, with newlines, double quotes and backslashes escaped according to JSON rules. The following only demonstrates field encoding and is not a directly runnable tool call:

```json
{"content":"Line one\nLine two: const title = \"example\";\n"}
```

Do not output truncated JSON, raw HTML/JS, comments, multiple calls, source ellipses or "the rest unchanged". If the content exceeds a single reply's capacity, say so first and plan a segmented approach the tools support — never let the extension guess and fill in the missing parts of a file.

## 7. Troubleshooting

| Symptom | What to check |
| --- | --- |
| No floating panel on Gemini | Confirm the full extension is loaded, the browser allows extension access to the site, and refresh the page after saving a draft on `gemini.google.com` |
| Still reports script failure / old version after an update | Reload the extension first, then refresh the AI page; open the popup and check that the version shown on the page matches the extension version |
| MCP not connected or HTTP 401 | Confirm Nexus is running and the port is correct; if authentication is enabled, check the matching Bridge Token — do not substitute the management token |
| Project permissions not queried / wrong project ID | Confirm the project is registered in Nexus, enter the actual ID, save the configuration and test the handshake again |
| AI keeps saying it cannot switch permissions | The AI cannot switch management permissions by design. Apply the permissions yourself in the extension popup, then have the AI query nexus_project_info again without citing the old chat state |
| Permission management fails | Check the management token, the saved project and the local 18080 management service. After a failure or timeout, refresh the actual state first; do not repeatedly click write operations |
| Filled back but not auto-sent | Check the switch is on and saved, then look at the popup diagnostics: the AI still generating, the input box being rebuilt, the draft having been edited, or the send button not being ready all block sending; send manually when needed |
| Long code did not run | Check the latest parse status. On format errors or truncation, have the model re-output complete valid JSON; do not hand-complete unknown source code and run it |
| Stops after reaching the consecutive-call limit | With the breaker on, the default limit is 20 rounds. Review the progress, then send a new task or turn the breaker off yourself; toggling it does not change auto-run/auto-send and does not replay old calls |

## 8. Security & Privacy

The extension only connects to allowed local MCP addresses, but the tool results you send to DeepSeek/Gemini still go to those third-party AI sites. Before filling results back, check whether they contain passwords, keys, private files and the like; a local bridge does not mean those results stay on your machine.

Management tokens and Bridge Tokens are stored in extension storage and are never written into the collaboration protocol, web configuration or clipboard. Mask sensitive information yourself when sharing configurations or error screenshots.

[Back to README](README.md) · [Changelog](CHANGELOG.md)
