# opencode-advisor

Ask a second model for its opinion, from inside [OpenCode](https://opencode.ai).

Two models are involved. Every setting below says which one it affects.

| Name | What it is | How you choose it |
|---|---|---|
| **Executor** (the consulting model) | The model doing your task. It calls the `advisor` tool. | OpenCode's normal model picker. This plugin never changes it. |
| **Advisor** (the consulted model) | The model that reviews the work and answers. | This plugin's `advisor` setting. |

The advisor runs only when you ask. With no advisor configured, nothing is spent.

## Requirements

OpenCode **2.5 or later**. For OpenCode 1.x, use the [`v1` branch](https://github.com/hareeshkar/opencode-advisor/tree/v1) and build it yourself.

## Install

```bash
git clone https://github.com/hareeshkar/opencode-advisor && cd opencode-advisor
npm install && npm run install:local
```

Then add the plugin to `~/.config/opencode/opencode.json`:

```json
{ "plugins": [{ "package": "./opencode-advisor" }] }
```

## Use

1. Run `/advisor-settings`, pick an advisor model, and save.
2. Ask in any of these ways:
   - `/advisor [what to focus on]`
   - include `advisor`, `advice` or `get consultation` in your message
   - ask plainly: "get a second opinion on this plan"

If the answer takes longer than 90 seconds, the executor carries on and the advice arrives on a later turn. The `advisor_status` tool lists consults and replays advice.

## Settings

Most people only need `advisor`, and perhaps `preset` and `advisorMode`.

### The three that matter

| Key | Affects | Default | Meaning |
|---|---|---|---|
| `advisor` | Advisor | none | `{ "providerID": "...", "id": "...", "variant": "..." }` (`variant` optional) |
| `preset` | Both | `balanced` | Sets three budgets at once, see below |
| `advisorMode` | Advisor | `review` | `review`: one tool-less call over a trimmed copy of the conversation. `agent`: a read-only child session that can also open your files |

| Preset | Consults per task | Conversation sent to advisor | Advice length |
|---|---|---|---|
| `economy` | 1 | 16K tokens | 4K tokens |
| `balanced` | 3 | 32K | 8K |
| `thorough` | 5 | 64K | 16K |
| `exhaustive` | 8 | 128K | 32K |

A key you set yourself beats the preset. If you set all three of `maxUsesPerTask`, `transcriptBudgetTokens` and `adviceTokenBudget`, the preset does nothing.

### What the executor is allowed to do

| Key | Default | Meaning |
|---|---|---|
| `maxUsesPerTask` | from preset | Successful consults per request of yours (1–200) |
| `maxAttempts` | 3 × consults + 2 | Safety stop on retries (1–2,000) |
| `advisorResponseWaitMs` | 90000 | How long the executor waits before carrying on. The advisor keeps running |
| `triggers` | `["advice","advisor","get consultation"]` | Words in your message that request a consult. `[]` turns this off |

### What the advisor receives

| Key | Default | Meaning |
|---|---|---|
| `transcriptBudgetTokens` | from preset | Most of the conversation it is sent (1,000–1,000,000, or `"64k"`) |
| `maxToolOutputTokens` | 750 | Most kept from any one tool result (16–500,000) |
| `pruning` | `standard` | `none` sends the whole conversation untrimmed and ignores both limits above |

In `agent` mode, files the advisor opens itself are not counted against these limits.

### What the advisor produces

| Key | Default | Meaning |
|---|---|---|
| `adviceTokenBudget` | from preset | Length the advisor is asked to keep to; longer replies are cut. It trims what the executor reads, but does not stop the advisor generating (or you paying for) more |
| `maxConsultMs` | 3600000 | Give up on the advisor after this long. Does not count as a use |

### Plugin

| Key | Default | Meaning |
|---|---|---|
| `logLevel` | `info` | `debug`, `info`, `warn` or `error` |

Above 128K of conversation or 32K of advice you get a warning: past that range, bigger usually makes reviews worse, not better.

## Where settings live

Highest wins:

1. `<project>/.opencode/opencode-advisor.json` (or `<project>/opencode-advisor.json`)
2. `~/.config/opencode/opencode-advisor.json`
3. `options` on the plugin entry in `opencode.json`
4. Environment variables: `ADVISOR_PROVIDER` + `ADVISOR_MODEL`, `ADVISOR_VARIANT`, `ADVISOR_MAX_USES`, `ADVISOR_MODE`, `ADVISOR_LOG`
5. Built-in defaults

`/advisor-settings` writes the project file if one exists, otherwise the global one. Files are strict JSON. Changes apply on the next consult, with no restart.

Example:

```json
{
  "advisor": { "providerID": "opencode-go", "id": "glm-5.3", "variant": "high" },
  "preset": "thorough",
  "advisorMode": "agent"
}
```

## Troubleshooting

- **"No advisor model is configured"**: run `/advisor-settings`.
- **Load error naming a config file**: that file is not valid JSON or has a bad value. The message says which.
- **Advisor seems to be missing context**: raise `transcriptBudgetTokens` or `maxToolOutputTokens`, or use `agent` mode.
- **`advisor_not_running`**: the call failed or passed `maxConsultMs`. Your consult count is unchanged.
- **Logs**: `~/.local/share/opencode/log/opencode.log`, search for `opencode-advisor`.

## Privacy and safety

- Review mode sends the advisor only the trimmed conversation, with no tools.
- Agent mode's child session may only read, search and list files (`.env` files excluded). Everything else is denied.
- The executor gets back only the advice, marked as a second opinion rather than instructions.
- Earlier advice is not re-sent as evidence; a short digest of it is included so the advisor can stay consistent.

## Development

```bash
npm run typecheck
npm test
npm run build
```

[MIT](LICENSE) © 2026 hareeshkar
