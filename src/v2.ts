/**
 * V2 adapter — the verified, native path (OpenCode ≥ 2.0).
 *
 * Mapping of our architecture onto V2 primitives:
 *   advisor tool        → ctx.tool.transform (zero-arg JSON-Schema tool)
 *   task reset          → ctx.session.hook("prompt")
 *   directive delivery  → ctx.session.hook("context")  (transient — never persisted)
 *   advisor sub-call    → ctx.generate.text (no session, no tools, no history)
 *   usage ledger        → ctx.storage (durable, plugin-scoped)
 *
 * Silent-failure defenses (per repo issue research #44788/#40808/#50590):
 *   - loud, structured logging on every registration and failure path
 *   - startup self-probe verifies the advisor tool is actually registered
 *   - every hook body is fail-safe: an exception in a hook must never break
 *     the host's model call
 */

import { ADVISOR_CONFIG_KEYS, loadAdvisorConfig, migrateStoredOverride, removeAdvisorConfigKeys, updateAdvisorConfig } from "./config.js"
import type { AdvisorConfigSnapshot } from "./config.js"
import { CONSULT_CONCURRENCY, ConsultLedger, runningMessage } from "./consults.js"
import type { ConsultRecord } from "./consults.js"
import { AdvisorEngine } from "./engine.js"
import { resolveOptions } from "./options.js"
import { CONFIG_OUTPUT_SCHEMA, CONFIG_SET_INPUT_SCHEMA } from "./settings.js"
import { ADVISOR_TOOL_DESCRIPTION, AGENT_MODE_PREFIX, TUI_CLAIM_KEY, advisorLabel, findTrigger, hasDirective, isAdvisorConfigured, isSettingsInvocation, shortlistAdvisorModels, triggerDirective } from "./prompts.js"
import { describeError, frameAdvice, isAdvisorOutputFrame, redactError } from "./sanitize.js"
import { PLUGIN_ID, PLUGIN_VERSION } from "./types.js"
import type { AdvisorOptions, ConsultResult, Host, LogLevel, Slice, UsageEntry } from "./types.js"

/* ------------------------------------------------------------------ */
/* transcript normalization                                            */
/* ------------------------------------------------------------------ */

/** Best-effort text extraction from arbitrary payloads. Handles bare arrays
 *  (e.g. ToolStateCompleted.content[]) — an earlier version only detected
 *  arrays nested under a `.content` key and returned "" for direct arrays,
 *  which silently dropped every completed tool result on the V2 path. */
function toText(v: unknown, depth = 0): string {
  if (typeof v === "string") return v
  if (v === null || v === undefined || depth > 2) return ""
  if (Array.isArray(v)) return v.map((c) => toText(c, depth + 1)).filter(Boolean).join("\n")
  if (typeof v !== "object") return ""
  const rec = v as Record<string, unknown>
  for (const key of ["text", "output", "content", "result", "data"]) {
    if (key in rec) {
      const s = toText(rec[key], depth + 1)
      if (s) return s
    }
  }
  return ""
}

/**
 * Extract evidence from a V2 assistant tool part, matched against the real
 * ToolState union (completed | error | streaming | running):
 *  - completed → rendered text content (+ file-attachment note); args are
 *    included only when explicitly labeled as args, never as output
 *  - error → "[error] message" (+ any partial content)
 *  - streaming/running → undefined (partial JSON is not evidence)
 */
function toolSlice(name: unknown, part: unknown): Slice | undefined {
  const state = (part as { state?: unknown })?.state
  if (!state || typeof state !== "object") return undefined
  const st = state as { status?: unknown; input?: unknown; content?: unknown; error?: unknown }
  const label = typeof name === "string" ? name : "unknown"
  if (st.status === "streaming" || st.status === "running") return undefined
  if (st.status === "error") {
    const err = st.error as { message?: unknown } | undefined
    const msg = err && typeof err.message === "string" ? err.message : ""
    const partial = toText(st.content)
    const text = [msg ? `[error] ${msg}` : "", partial].filter(Boolean).join("\n")
    return text ? { role: "tool", name: label, text } : undefined
  }
  // completed (or unrecognized status carrying content): prefer rendered text
  const parts: string[] = []
  let files = 0
  if (Array.isArray(st.content)) {
    for (const c of st.content) {
      if (c !== null && typeof c === "object") {
        const block = c as Record<string, unknown>
        if (block.type === "text" && typeof block.text === "string" && block.text !== "") {
          parts.push(block.text)
        } else if (block.type === "file") {
          files++
        }
      }
    }
  }
  if (files > 0) parts.push(`[${files} file attachment(s) omitted]`)
  if (parts.length === 0) {
    // No rendered content: fall back to args, explicitly labeled so the
    // advisor never mistakes the invocation for its result.
    const fromArgs = toText(st.input)
    if (fromArgs) parts.push(`[args] ${fromArgs}`)
  }
  if (parts.length > 0) return { role: "tool", name: label, text: parts.join("\n") }
  // last resort: bounded JSON of whatever the state holds
  try {
    const json = JSON.stringify(state)
    if (json && json !== "{}" && json !== "null") {
      return { role: "tool", name: label, text: json.slice(0, 400) }
    }
  } catch {
    /* circular — drop */
  }
  return undefined
}

/** Normalize V2 `session.context()` messages into host-agnostic slices. */
export function normalizeV2Transcript(messages: unknown): Slice[] {
  const out: Slice[] = []
  if (!Array.isArray(messages)) return out
  for (const m of messages) {
    if (m === null || typeof m !== "object") continue
    const msg = m as Record<string, unknown>
    const type = msg.type
    if (type === "user" || type === "synthetic") {
      const rawText = typeof msg.text === "string" ? msg.text : ""
      const text = rawText || toText(msg.content) || toText(msg.parts)
      const files = Array.isArray(msg.files) ? msg.files.length : 0
      if (text || files > 0) {
        out.push({
          role: "user",
          name: type === "synthetic" ? "synthetic" : undefined,
          text: text || `[${files} image attachment(s); no extracted text]`,
        })
      }
      continue
    }
    if (type === "assistant") {
      const content = msg.content
      if (Array.isArray(content)) {
        for (const part of content) {
          const p = part as Record<string, unknown>
          if (p?.type === "text" && typeof p.text === "string" && p.text.trim() !== "") {
            out.push({ role: "assistant", text: p.text })
          } else if (p?.type === "tool") {
            const s = toolSlice(p.name, p)
            // Evidence hygiene: prior advisor replies are the model's own
            // voice — never feed them back (self-imitation channel).
            if (s && !isAdvisorOutputFrame(s.text)) out.push(s)
          }
          // reasoning parts are intentionally skipped: verbose, low advisor value
        }
      }
      continue
    }
    if (type === "shell") {
      const text = typeof msg.text === "string" ? msg.text : toText(msg.output)
      if (text && !isAdvisorOutputFrame(text)) out.push({ role: "tool", name: "shell", text })
      continue
    }
    // system / compaction / idle / skill / *Selected → no advisor signal
  }
  // Evidence hygiene: the in-flight assistant text of the CURRENT turn is a
  // draft, not evidence — GLM-5.3 was observed continuing the executor's own
  // sentence (live regression 2026-09-26, attempt 1). Completed prior turns
  // remain; at least one slice is always kept.
  while (out.length > 1 && out[out.length - 1]!.role === "assistant") out.pop()
  return out
}

/** Last assistant text in a session message list (agent-mode advice extraction). */
export function extractLastAssistantText(messages: unknown): string {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { type?: unknown; content?: unknown } | undefined
    if (!m || String(m.type ?? "") !== "assistant") continue
    if (!Array.isArray(m.content)) continue
    const texts: string[] = []
    for (const c of m.content) {
      const part = c as { type?: unknown; text?: unknown }
      if (part && part.type === "text" && typeof part.text === "string" && part.text.trim() !== "") {
        texts.push(part.text)
      }
    }
    if (texts.length > 0) return texts.join("\n").trim()
  }
  return ""
}

/* ------------------------------------------------------------------ */
/* plugin                                                              */
/* ------------------------------------------------------------------ */

const EMPTY_INPUT = { type: "object", properties: {}, additionalProperties: false }

/** Stop a child session's in-flight turn. Best-effort: an interrupt that the
 *  host rejects must never mask the original consult failure. */
async function interruptChild(ctx: any, childID: string): Promise<void> {
  try {
    await ctx.session.interrupt?.({ sessionID: childID })
  } catch {
    /* best-effort */
  }
}

export function createV2Plugin(): { id: string; setup: (ctx: unknown) => Promise<() => void> } {
  return {
    id: PLUGIN_ID,
    async setup(ctxUnknown: unknown): Promise<() => void> {
      const ctx = ctxUnknown as import("@opencode/plugin").Plugin.Context
      const directory =
        typeof ctx?.location?.directory === "string" && ctx.location.directory !== "" ? ctx.location.directory : undefined
      let snapshot: AdvisorConfigSnapshot
      let opts: AdvisorOptions
      try {
        // Priority: defaults < env < opencode.json options < global file <
        // project file. The files are the persistent source of truth.
        snapshot = await loadAdvisorConfig({ directory, options: ctx?.options })
        opts = resolveOptions(snapshot.merged)
      } catch (err) {
        // loud + rethrow: a misconfigured plugin must not load silently
        console.error(`[${PLUGIN_ID}] CONFIG ERROR: ${err instanceof Error ? err.message : String(err)}`)
        throw err
      }

      const RANK = { debug: 0, info: 1, warn: 2, error: 3 } as const
      const log = (level: LogLevel, message: string, data?: unknown): void => {
        if (RANK[level] < RANK[opts.logLevel]) return
        const line = `[${PLUGIN_ID}] ${message}`
        if (level === "error") console.error(line, data ?? "")
        else if (level === "warn") console.warn(line, data ?? "")
        else console.log(line, data ?? "")
      }

      // serialize usage writes so concurrent consults can't drop entries
      let usageChain: Promise<void> = Promise.resolve()
      const persistUsage = (entry: UsageEntry): Promise<void> => {
        usageChain = usageChain
          .then(async () => {
            const key = `usage:${entry.date}`
            const prev = (await ctx.storage.get(key)) as UsageEntry | undefined
            const merged: UsageEntry = prev
              ? {
                  date: entry.date,
                  calls: prev.calls + entry.calls,
                  errors: prev.errors + entry.errors,
                  estTokensIn: prev.estTokensIn + entry.estTokensIn,
                  estTokensOut: prev.estTokensOut + entry.estTokensOut,
                  adviceChars: prev.adviceChars + entry.adviceChars,
                }
              : entry
            await ctx.storage.set(key, { ...merged })
          })
          .catch(() => {})
        return usageChain
      }

      const host: Host = {
        getTranscript: async (sessionID) => {
          const messages = await ctx.session.context({ sessionID })
          return normalizeV2Transcript(messages)
        },
        runAdvisor: async (prompt, signal, sessionID, _nonce, model) => {
          // AGENT MODE: a read-only child session investigates, then advises.
          if (opts.advisorMode === "agent") return runAdvisorAgent(prompt, model, signal)
          // REVIEW MODE: one stateless generation — no session, history or tools.
          const ref: { providerID: string; id: string; variant?: string } = { providerID: model.providerID, id: model.id }
          if (model.variant) ref.variant = model.variant
          // Continuity: the advisor is told where it is and what it said before.
          let dispatchPrompt = `SESSION CONTEXT: working directory ${directory ?? process.cwd()}; plugin opencode-advisor v${PLUGIN_VERSION}.\n\n${prompt}`
          const priorAdvice = ledger
            .list(sessionID)
            .filter((r) => r.state === "completed" && r.advice)
            .slice(0, 2)
          if (priorAdvice.length > 0) {
            const digest = priorAdvice
              .map((r) => `- earlier consult: ${(r.advice ?? "").split("\n").slice(2).join(" ").slice(0, 240)}`)
              .join("\n")
            dispatchPrompt += `\n\nPRIOR ADVISORY CONTEXT (this task — earlier consult conclusions; if your advice contradicts them, say why):\n${digest}\n`
          }
          // Empty completions are a real transient (usage-limit windows,
          // provider hiccups): retry once.
          for (let attempt = 1; attempt <= 2; attempt++) {
            if (signal.aborted) throw new Error("advisor sub-call aborted")
            const res = (await ctx.experimental.generate.text({ prompt: dispatchPrompt, model: ref }, { signal })) as { text?: unknown } | undefined
            if (typeof res?.text === "string" && res.text.trim() !== "") return res.text
            if (attempt === 1) log("warn", "advisor returned an empty response — retrying once")
          }
          throw new Error("advisor returned no text")
        },
        persistUsage,
        log,
      }
      // §6 migration: a pick stored by the pre-0.7 settings UI has no file to
      // land in. Move it to the GLOBAL config file once, then retire the
      // storage key. Runs before the engine exists so the resolved options
      // already include the migrated pick. On failure the key is kept.
      try {
        if (ctx.storage && typeof ctx.storage.get === "function") {
          const result = await migrateStoredOverride({
            storage: ctx.storage,
            globalPath: snapshot.files.global,
            fileSetsAdvisor: snapshot.tiers.advisor === "global" || snapshot.tiers.advisor === "project",
            log: (message) => log("info", message),
          })
          if (result === "migrated") {
            snapshot = await loadAdvisorConfig({ directory, options: ctx?.options })
            opts = resolveOptions(snapshot.merged)
          }
        }
      } catch (err) {
        log("warn", "config migration failed (will retry on next load)", err)
      }
      if (!isAdvisorConfigured(opts.advisor)) {
        // Safe-by-default: fresh installs load UNCONFIGURED (zero spend).
        // The advisor tool stays registered and answers with setup steps;
        // /advisor-settings or a config file configures it.
        console.warn(
          `[${PLUGIN_ID}] no advisor model configured yet — the advisor tool will return setup steps until one is set (via /advisor-settings or ${snapshot.files.global}).`,
        )
      }
      // Async consult lifecycle (v0.8.0): ledger + lifecycle sweep. The
      // ledger keeps the last 100 consults (in memory — never prompts).
      // Lifecycle sweep: every `running` entry is stale by definition at
      // setup (this process owns no detached promises from a previous
      // instance) — fail them all so hot-reload orphans cannot permanently
      // occupy concurrency slots. Idempotent.
      // Durable consult ledger: records survive reloads (advisor_status keeps
      // its history across config-write reload bursts) and per-consult spend
      // becomes attributable — the global usage ledger is a date aggregate
      // that concurrent sessions pollute (live finding AN-2). Records only —
      // never prompts.
      const ledger = new ConsultLedger(undefined, {
        load: async () => (await ctx.storage.get("consult:ledger")) as ConsultRecord[] | undefined,
        save: async (records) => {
          await ctx.storage.set("consult:ledger", records as unknown as Record<string, never>[])
        },
      })
      await ledger.hydrate()
      // Bounded stale reaper: only consults past ceiling + grace are orphans
      // (a restart killed their detached promise). NEVER fail in-window
      // consults — a re-instantiated ledger must not kill a live detached
      // promise completing on the old instance (regression DEFECT-1).
      const reaped = ledger.reapStale(opts.maxConsultMs)
      if (reaped.length > 0) {
        log("warn", `consult reaper failed ${reaped.length} stale consult(s): ${reaped.join(", ")}`)
      }
      const engine = new AdvisorEngine(opts, host)
      // Child sessions spawned by AGENT-MODE advisor consults. Used as a
      // recursion guard: a consult originating inside one of these returns
      // an error instead of spawning another child (bounded depth).
      const advisorChildSessions = new Set<string>()
      /** AGENT MODE: read-only child session that investigates, then advises. */
      const runAdvisorAgent = async (
        prompt: string,
        model: { providerID: string; id: string; variant?: string },
        signal: AbortSignal,
      ): Promise<string> => {
        const created = (await ctx.session.create({
          title: "advisor consult",
          agent: "plan",
          model: { providerID: model.providerID, id: model.id, ...(model.variant ? { variant: model.variant } : {}) },
          // Allowlist (last match wins): deny everything, then allow looking.
          permissions: [
            { action: "*", resource: "*", effect: "deny" },
            { action: "read", resource: "*", effect: "allow" },
            { action: "glob", resource: "*", effect: "allow" },
            { action: "grep", resource: "*", effect: "allow" },
            { action: "read", resource: "*.env", effect: "deny" },
            { action: "read", resource: "*.env.*", effect: "deny" },
          ],
        })) as { id?: unknown } | undefined
        const childID = String((created as { id?: unknown })?.id ?? "")
        if (childID === "") throw new Error("agent-mode advisor: child session creation returned no id")
        advisorChildSessions.add(childID)
        try {
          // Forward the consult signal: a ceiling expiry must cancel the child's in-flight turn, not leave it running.
          await ctx.session.prompt({ sessionID: childID, text: `${AGENT_MODE_PREFIX}${prompt}` }, { signal })
          await ctx.session.wait({ sessionID: childID }, { signal })
          const messages = (await ctx.session.context({ sessionID: childID })) as unknown[]
          const lastText = extractLastAssistantText(messages)
          // Provenance honesty: did the child actually inspect anything?
          let toolCalls = 0
          for (const m of messages) {
            const parts = (m as { content?: unknown })?.content
            if (!Array.isArray(parts)) continue
            for (const part of parts) if ((part as { type?: unknown })?.type === "tool") toolCalls++
          }
          if (lastText === "") throw new Error("agent-mode advisor: child session finished without any text")
          if (toolCalls === 0) {
            return `${lastText}\n\n[NOTE: no files were examined in this consult — advice is based solely on the supplied conversation.]`
          }
          return `${lastText}\n\n[Verified against the repository: ${toolCalls} tool inspection(s) performed.]`
        } finally {
          advisorChildSessions.delete(childID)
          // Interrupt first: removing the session must not race a live turn.
          if (signal.aborted) await interruptChild(ctx, childID)
          try {
            await (ctx.session as { remove?: (input: { sessionID: string }) => Promise<void> }).remove?.({ sessionID: childID })
          } catch {
            /* cleanup is best-effort; a stray read-only session is harmless */
          }
        }
      }

      // Hook/tool/RPC registrations must be disposed on unload — otherwise a
      // plugin reload leaks callbacks and injections fire repeatedly.
      const regs: Array<{ dispose(): Promise<void> }> = []
      // Handle for the settings command so a TUI claim can dispose it.
      let settingsRegistration: { dispose(): Promise<void> } | undefined
      // Does the TUI plugin own /advisor-settings? (persisted claim)
      let tuiClaimed = false
      try {
        tuiClaimed = (await ctx.storage.get(TUI_CLAIM_KEY)) === true
      } catch {
        /* storage unavailable — assume no claim */
      }
      // Transient consult directives (trigger words / /advisor) — delivered
      // as invisible system text on the next primary model call, never
      // written into the user's message (no conversation bloat, no
      // persisted boilerplate). TTL guards against stale deliveries.
      const pendingDirectives = new Map<string, { text: string; at: number }>()
      const DIRECTIVE_TTL_MS = 15 * 60_000
      // Late advice / failure notices waiting for the next model call.
      const pendingSystem = new Map<string, { texts: string[]; at: number }>()
      const queueSystemInjection = (sessionID: string, texts: string[]): void => {
        const merged = [...(pendingSystem.get(sessionID)?.texts ?? []), ...texts]
        pendingSystem.set(sessionID, { texts: merged.slice(-6), at: Date.now() })
      }
      const takeSystemInjection = (sessionID: string): string[] => {
        const p = pendingSystem.get(sessionID)
        if (!p) return []
        pendingSystem.delete(sessionID)
        return Date.now() - p.at > DIRECTIVE_TTL_MS ? [] : p.texts
      }
      const takeDirective = (sessionID: string): string | undefined => {
        const d = pendingDirectives.get(sessionID)
        if (!d) return undefined
        pendingDirectives.delete(sessionID)
        return Date.now() - d.at > DIRECTIVE_TTL_MS ? undefined : d.text
      }
      // ---- configuration: files are the single source of truth ----------
      // get/set/reset operate on the JSON config files; set/reset also apply
      // the resolved result to this running instance immediately (no
      // restart). Manual file edits are picked up on the next get/set/reset,
      // so the settings UI reads before displaying and never lies.
      const reloadConfig = async (): Promise<{ resolved: AdvisorOptions; snapshot: AdvisorConfigSnapshot }> => {
        const fresh = await loadAdvisorConfig({ directory, options: ctx?.options })
        const resolved = resolveOptions(fresh.merged)
        snapshot = fresh
        opts = resolved
        engine.applyOptions(resolved)
        engine.setAdvisor(resolved.advisor)
        return { resolved, snapshot: fresh }
      }
      const configOutput = (resolved: AdvisorOptions, snap: AdvisorConfigSnapshot): Record<string, unknown> => ({
        config: {
          providerID: resolved.advisor.providerID,
          id: resolved.advisor.id,
          variant: resolved.advisor.variant ?? "",
          source: snap.tiers.advisor ?? "default",
          preset: typeof snap.merged.preset === "string" ? snap.merged.preset : "",
          advisorMode: resolved.advisorMode,
          maxUsesPerTask: resolved.maxUsesPerTask,
          maxAttempts: resolved.maxAttempts,
          advisorResponseWaitMs: resolved.advisorResponseWaitMs,
          maxConsultMs: resolved.maxConsultMs,
          adviceTokenBudget: resolved.adviceTokenBudget,
          transcriptBudgetTokens: resolved.transcriptBudgetTokens,
          maxToolOutputTokens: resolved.maxToolOutputTokens,
          pruning: resolved.pruning,
          triggers: resolved.triggers,
          logLevel: resolved.logLevel,
        },
        tiers: snap.tiers,
        files: { global: snap.files.global, project: snap.files.project, used: snap.files.used },
      })
      /** Phase-1 rule: an existing project file wins, otherwise global. */
      const pickConfigTarget = (scope: unknown): string => {
        if (scope === "global") return snapshot.files.global
        if (scope === "project") {
          return snapshot.files.project !== "" ? snapshot.files.project : snapshot.files.projectDotOpencode
        }
        return snapshot.files.project !== "" ? snapshot.files.project : snapshot.files.global
      }
      // RPC surface for the TUI settings UI (and any client). Plain portable
      // definition — no runtime dependency on @opencode/plugin/rpc. The
      // handler output is the effective config + provenance (tier per key and
      // the files actually read), which is exactly what the editor displays.
      try {
        const regRpc = await ctx.rpc.register(
          {
            id: "opencode-advisor",
            methods: {
              get: { input: EMPTY_INPUT, output: CONFIG_OUTPUT_SCHEMA },
              set: { input: CONFIG_SET_INPUT_SCHEMA, output: CONFIG_OUTPUT_SCHEMA },
              reset: {
                input: { type: "object", properties: { scope: { type: "string" } }, additionalProperties: false },
                output: CONFIG_OUTPUT_SCHEMA,
              },
              "claim": {
                input: { type: "object", properties: {}, additionalProperties: false },
                output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
              },
            },
            events: {},
          },
          {
            get: async () => {
              const { resolved, snapshot: snap } = await reloadConfig()
              return configOutput(resolved, snap)
            },
            set: async (input: any) => {
              let draft: Record<string, unknown>
              if (input?.doc !== undefined) {
                if (input.doc === null || typeof input.doc !== "object" || Array.isArray(input.doc)) {
                  throw new Error('advisor.set: "doc" must be a JSON object')
                }
                draft = input.doc as Record<string, unknown>
              } else if (
                typeof input?.providerID === "string" &&
                input.providerID !== "" &&
                typeof input?.id === "string" &&
                input.id !== ""
              ) {
                // Legacy pre-0.7 picker payload → { advisor: … }.
                draft = {
                  advisor: {
                    providerID: input.providerID,
                    id: input.id,
                    ...(typeof input.variant === "string" && input.variant !== "" ? { variant: input.variant } : {}),
                  },
                }
              } else {
                throw new Error('advisor.set: provide a "doc" object (or legacy providerID/id)')
              }
              // null values mean "remove this key from the file" — the UI's
              // "Inherit" choice. Everything else is an explicit value.
              const set: Record<string, unknown> = {}
              const remove: string[] = []
              for (const [key, value] of Object.entries(draft)) {
                if (value === null) remove.push(key)
                else set[key] = value
              }
              // Validate BEFORE touching disk: resolveOptions throws precise
              // errors naming the key and bounds.
              resolveOptions(set)
              const target = pickConfigTarget(input?.scope)
              await updateAdvisorConfig(target, { set, remove })
              const { resolved, snapshot: snap } = await reloadConfig()
              log(
                "info",
                `config written → ${target} (advisor: ${isAdvisorConfigured(resolved.advisor) ? advisorLabel(resolved.advisor) : "unconfigured"})`,
              )
              return configOutput(resolved, snap)
            },
            reset: async (input: any) => {
              const target = pickConfigTarget(input?.scope)
              await removeAdvisorConfigKeys(target, ADVISOR_CONFIG_KEYS)
              const { resolved, snapshot: snap } = await reloadConfig()
              log("info", `config reset → ${target}`)
              return configOutput(resolved, snap)
            },
            "claim": async () => {
              try {
                await ctx.storage.set(TUI_CLAIM_KEY, true)
              } catch {
                /* storage unavailable — claim is best-effort */
              }
              if (settingsRegistration) {
                try {
                  await settingsRegistration.dispose()
                } catch {
                  /* already disposed */
                }
                settingsRegistration = undefined
              }
              log("info", "TUI claimed /advisor-settings — native picker active, server flow suppressed")
              return { ok: true }
            },
          },
        )
        regs.push(regRpc)
      } catch (err) {
        log("warn", "RPC registration failed (settings UI will be unavailable; file editing still works)", err)
      }
      // Hook/tool registrations must be disposed on unload — otherwise a
      // plugin reload leaks callbacks and injections fire repeatedly.
      // Did our own transform see the tool land in the editor? Stronger than
      // a global name search for the startup self-probe.
      let editorSawAdvisor = false

      // --- 1) the zero-arg advisor tool ---------------------------------
      try {
        const reg1 = await ctx.tool.transform((editor: any) => {
          editor.add({
            name: "advisor",
            description: ADVISOR_TOOL_DESCRIPTION,
            options: { codemode: false },
            input: EMPTY_INPUT,
            execute: async (_input: unknown, tctx: any) => {
              // PER-CONSULT, not per-plugin-instance. This flag used to live in
              // setup scope, so once any consult's sync wait expired the flag stayed
              // true for the rest of that instance and leaked into every later
              // consult's delivery decision: a later consult that completed INSIDE
              // its own wait window was injected even though its tool result already
              // carried the advice (double delivery). Live finding 2026-09-27.
              let waitExpired = false
              const sessionID = String(tctx?.sessionID ?? "")
              if (!sessionID) {
                return { content: "advisor_tool_result_error: unavailable — tool context carries no sessionID" }
              }
              if (advisorChildSessions.has(sessionID)) {
                return {
                  content:
                    "advisor_tool_result_error: unavailable — nested advisor sessions are not supported. You ARE the advisor: answer with your guidance.",
                }
              }
              // Config freshness: apply on-disk config changes instantly, with
              // or without a plugin reload. Live finding A3 (2026-09-26): a
              // just-changed config was still served by the stale previous
              // instance — an unconfigured install dispatched a paid consult.
              try {
                const fresh = await loadAdvisorConfig({ directory, options: ctx?.options })
                const freshOpts = resolveOptions(fresh.merged)
                if (JSON.stringify(freshOpts) !== JSON.stringify(opts)) {
                  opts = freshOpts
                  engine.applyOptions(freshOpts)
                  engine.setAdvisor(freshOpts.advisor)
                  log("info", "config changed on disk — applied to the running instance")
                }
              } catch (err) {
                // A broken config must never produce a consult against unknown
                // options: fail the consult with a framed config error (the
                // load/reload path already surfaced the same problem loudly).
                const reason = err instanceof Error ? err.message : String(err)
                return { content: `advisor_tool_result_error: advisor_config_error — ${reason}` }
              }
              if (ledger.runningCount() >= CONSULT_CONCURRENCY) {
                // Nothing started — the consult cap is not consumed.
                return {
                  content:
                    "advisor_tool_result_error: advisor_not_running — maximum 2 consultations already running. Check advisor_status; do not start another consultation.",
                }
              }
              // Lifecycle: the consult gets its OWN controller — the tool's
              // signal gates only the synchronous wait (executor interruption
              // cancels WAITING, never THINKING). Once launched, a consult
              // lives until completion or maxConsultMs.
              const consultController = new AbortController()
              const startedAt = ledger.now()
              const consultId = `c${startedAt.toString(36)}${Math.random().toString(36).slice(2, 6)}`
              ledger.start({
                id: consultId,
                sessionID,
                mode: opts.advisorMode,
                model: advisorLabel(engine.advisor()),
              })
              const consultPromise = engine.consult(sessionID, consultController.signal)
              // Delivery + terminal ownership, attached AT SPAWN: a rejection
              // after this tool returned must never become an unhandled
              // rejection, and completed advice must be delivered through the
              // native injection channel and recorded for advisor_status.
              consultPromise
                .then((r) => {
                  try {
                    void ctx.storage
                      .set("diag:health", { sessionID, time: Date.now(), ...engine.health(sessionID) })
                      .catch(() => {})
                  } catch {
                    /* diagnostics only */
                  }
                  if (r.ok) {
                    const framed = frameAdvice(r.advice, advisorLabel(engine.advisor()), opts.advisorMode)
                    ledger.complete(consultId, framed)
                    if (waitExpired) {
                      // Settled after the wait window: deliver through the
                      // injection channel (the executor never saw it).
                      queueSystemInjection(sessionID, [framed])
                      ledger.markInjected(consultId)
                    } else {
                      // Settled inside the window: the tool result already
                      // carried it — record inline delivery, inject nothing.
                      ledger.markInline(consultId)
                    }
                    log("info", `background consult ${consultId} completed (${waitExpired ? "delivered via injection" : "delivered inline"})`)
                  } else {
                    // Delivery symmetry (failure side): the executor needs the
                    // terminal notice ONLY when it already heard RUNNING, i.e.
                    // when the consult outlived the sync wait window. A failure
                    // that settles INSIDE the window is already carried verbatim
                    // by the tool result, so injecting as well double-reports
                    // it (live finding 2026-09-27: a 29 ms `model_not_found`
                    // launch failure produced both the tool error and an
                    // `ADVISOR NOT RUNNING` injection for the same consult).
                    //
                    // Gating on `waitExpired` also subsumes the old
                    // `preDispatch` allowlist: `max_uses_exceeded` and
                    // `not_configured` are decided before any await, so they
                    // can only ever settle inside the window and therefore
                    // never inject.
                    const reason =
                      r.errorCode === "execution_time_exceeded"
                        ? `advisor_not_running — no response within ${Math.round(opts.maxConsultMs / 1000)}s`
                        : `${r.errorCode} — ${r.message}`
                    ledger.fail(consultId, reason)
                    if (waitExpired) {
                      // The executor already heard RUNNING — it must also learn
                      // the consult died.
                      queueSystemInjection(sessionID, [
                        `ADVISOR NOT RUNNING — consult ${consultId}: ${reason}. The cap was not consumed — retry or continue the task.`,
                      ])
                    }
                    log("warn", `background consult ${consultId} failed: ${reason}`)
                  }
                })
                .catch((err: unknown) => {
                  const reason = `advisor_not_running — ${redactError(describeError(err))}`
                  ledger.fail(consultId, reason)
                  // Same gate as above: an unexpected throw that settles
                  // inside the wait window is already in the tool result.
                  if (waitExpired) {
                    queueSystemInjection(sessionID, [
                      `ADVISOR NOT RUNNING — consult ${consultId}: ${reason}. The cap was not consumed — retry or continue the task.`,
                    ])
                  }
                  log("warn", `background consult ${consultId} failed`, err)
                })
              // Synchronous wait window: block the executor for a normal
              // answer; on expiry return RUNNING and let the consult finish
              // in the background. Launch failures inside the window fail
              // fast — they are never awaited out.
              const settled = consultPromise.then((r) => ({ kind: "done" as const, r }))
              settled.catch(() => {}) // failure ownership belongs to the chain above
              const syncWait = new Promise<"wait">((resolve) => {
                const timer = setTimeout(() => {
                  waitExpired = true
                  resolve("wait")
                }, opts.advisorResponseWaitMs)
                if (typeof timer === "object" && timer !== null && "unref" in timer) {
                  (timer as { unref(): void }).unref()
                }
              })
              let raced: { kind: "done"; r: ConsultResult } | "wait"
              try {
                raced = await Promise.race([settled, syncWait])
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err)
                ledger.fail(consultId, `advisor_not_running — ${reason}`)
                log("warn", `consult launch failed: ${reason}`)
                return { content: `advisor_tool_result_error: advisor_not_running — ${reason}` }
              }
              if (raced === "wait") {
                return { content: runningMessage(consultId, ledger.now() - startedAt) }
              }
              const r = raced.r
              // Observable hook-delivery signal: last-write-wins health per
              // consult (bounded: 1 small write per consult, not per call).
              // Lets post-hoc analysis distinguish "hooks never delivered"
              // (steps high) from "model chose not to call" — the key
              // ambiguity of the pilot benchmark.
              try {
                void ctx.storage
                  .set("diag:health", { sessionID, time: Date.now(), ...engine.health(sessionID) })
                  .catch(() => {})
              } catch {
                /* storage unavailable — diagnostics only */
              }
              if (!r.ok) {
                ledger.fail(consultId, `${r.errorCode} — ${r.message}`)
                log("warn", `consult failed: ${r.errorCode} — ${r.message}`)
                return { content: `advisor_tool_result_error: ${r.errorCode} — ${r.message}` }
              }
              const framedSync = frameAdvice(r.advice, advisorLabel(engine.advisor()), opts.advisorMode)
              ledger.complete(consultId, framedSync)
              ledger.markInline(consultId)
              return { content: framedSync }
            },
          })
          editor.add({
            name: "advisor_status",
            options: { codemode: false },
            description:
              "Check advisor consultation status for this session (running/completed/failed) and replay delivered advice. Zero parameters.",
            input: EMPTY_INPUT,
            execute: async (_input: unknown, tctx: any) => {
              const sessionID = String(tctx?.sessionID ?? "")
              const records = ledger.list(sessionID)
              if (records.length === 0) {
                return { content: "No advisor consultations recorded in this session yet." }
              }
              const now = ledger.now()
              const blocks = records.map((r) => {
                const elapsed = Math.max(1, Math.round((r.elapsedMs ?? now - r.startedAt) / 1000))
                const head = `${r.id} · ${r.mode} · ${r.model} · ${r.state.toUpperCase()} · ${elapsed}s · delivery ${r.delivery}`
                if (r.state === "completed" && r.advice) return `${head}\n${r.advice}`
                if (r.state === "failed") return `${head}\n${r.error ?? "failed"}`
                return head
              })
              return { content: blocks.join("\n\n") }
            },
          })
          try {
            editorSawAdvisor = editor.list().some((t: any) => String(t?.id ?? "") === "advisor")
          } catch {
            /* editor introspection unavailable — fall back to ctx.tool.list() */
          }
        })
        regs.push(reg1)
      } catch (err) {
        log("error", "FAILED to register advisor tool — plugin non-functional", err)
        throw err
      }

      // --- 2) task reset + trigger-word routing on admitted prompts -----
      // Trigger words (advice/advisor/get consultation, configurable) queue
      // a TRANSIENT consult directive — delivered as invisible system text
      // on the next primary model call, never written into the user's
      // message. The visible conversation stays clean; nothing is persisted
      // into history or compaction.
      try {
        const reg2 = await ctx.session.hook("prompt", (event: any) => {
          try {
            const sid = String(event?.sessionID ?? "")
            if (sid) engine.resetTask(sid)
            const text = typeof event?.prompt?.text === "string" ? event.prompt.text : ""
            if (
              sid !== "" &&
              text !== "" &&
              // the agent-mode child's own prompt says "advisor": never route it
              !advisorChildSessions.has(sid) &&
              !hasDirective(text) &&
              !isSettingsInvocation(text) &&
              !pendingDirectives.has(sid)
            ) {
              const matched = findTrigger(text, opts.triggers)
              if (matched) {
                pendingDirectives.set(sid, { text: triggerDirective(matched), at: Date.now() })
                log("info", `advisor trigger "${matched}" — directive queued (transient system delivery)`)
              }
            }
          } catch (err) {
            log("warn", "prompt hook body failed (ignored — prompt proceeds)", err)
          }
        })
        regs.push(reg2)
      } catch (err) {
        log("warn", "prompt hook registration failed (per-task caps degrade to per-session; triggers inactive)", err)
      }

      // --- 2b) /advisor slash command ------------------------------------
      // The user's visible prompt stays minimal (their focus, or one short
      // line); the consult directive travels as transient system text.
      try {
        const regCmd = await ctx.command.transform((editor: any) => {
          editor.add({
            name: "advisor",
            description: "Consult the high-judgment advisor model about the current task or a focus question.",
            execute: async ({ sessionID, prompt, delivery }: any) => {
              const focus = String(prompt?.text ?? "").trim()
              if (sessionID && !pendingDirectives.has(sessionID)) {
                pendingDirectives.set(sessionID, { text: triggerDirective("/advisor", "command"), at: Date.now() })
              }
              await ctx.session.prompt({
                sessionID,
                text: focus !== "" ? focus : "Review the current task with the advisor.",
                delivery,
              })
            },
          })
        })
        regs.push(regCmd)
      } catch (err) {
        log("warn", "/advisor command registration failed (trigger words still work)", err)
      }

      // --- 2c) /advisor-settings slash command (executor fallback) --------
      // Guided advisor-model selection for hosts WITHOUT the CLI plugin:
      // the plugin renders a token-lean shortlist, the executor asks via the
      // native question tool, and writes the choice into opencode.json
      // (transparent diff, hot-reload applies it). When the TUI plugin has
      // claimed the UI (storage flag), this flow is skipped so there is
      // exactly one /advisor-settings entry (the native picker).
      if (tuiClaimed) {
        log("info", "TUI owns /advisor-settings — executor settings flow skipped")
      } else {
        try {
          const regSettings = await ctx.command.transform((editor: any) => {
          editor.add({
            name: "advisor-settings",
            description: "Choose the advisor model and variant via a guided question flow.",
            execute: async ({ sessionID, prompt, delivery }: any) => {
              let rendered = "(catalog unavailable — ask the user to name a configured provider/model)";
              try {
                const models = (await ctx.model.list()) as any
                const list = Array.isArray(models) ? models : (models?.data ?? [])
                const clean = (Array.isArray(list) ? list : [])
                  .map((m: any) => ({
                    providerID: String(m?.providerID ?? ""),
                    id: String(m?.id ?? ""),
                    name: typeof m?.name === "string" ? m.name : "",
                  }))
                  .filter((m) => m.providerID !== "" && m.id !== "")
                const entries = shortlistAdvisorModels(clean, engine.advisor())
                if (entries.length > 0) {
                  rendered = entries
                    .map(
                      (m) =>
                        `- ${m.providerID}/${m.id}${m.name !== "" ? ` — ${m.name}` : ""}${m.current ? " (current, Recommended)" : ""}`,
                    )
                    .join("\n")
                }
              } catch (err) {
                log("warn", "advisor-settings: model catalog unreadable", err)
              }
              const focus = String(prompt?.text ?? "").trim()
              await ctx.session.prompt({
                sessionID,
                text: [
                  "The user opened advisor settings. Keep it token-lean — do NOT list the full model catalog.",
                  "1. Ask which advisor model they want via the question tool with EXACTLY these options (the tool also accepts a typed custom answer):",
                  rendered,
                  '2. Then ask which variant/thinking effort they want (or "default"/none).',
                  `3. Write their choice into the "advisor" key of ${snapshot.files.global} (create the file as {} if missing; it overrides opencode.json) as { "providerID": "...", "id": "..." } plus "variant" only if they chose one. Edit ONLY that key, preserve every other, and re-read to verify.`,
                  "4. Confirm the switch as provider/model[#variant] and note it applies from the next consultation.",
                  `User focus: ${focus !== "" ? focus : "(none)"}`,
                ].join("\n"),
                delivery,
              })
            },
          })
        })
        regs.push(regSettings)
        settingsRegistration = regSettings
        } catch (err) {
          log("warn", "/advisor-settings command registration failed", err)
        }
      }

      // --- 3) transient system delivery ----------------------------------
      // Only two things are ever added to a request: a user-requested consult
      // directive (trigger words / /advisor) and advice or a failure notice
      // from a consult that outlived its wait window. One-shot, never stored.
      try {
        const reg3 = await ctx.session.hook("context", (event: any) => {
          try {
            const sid = String(event?.sessionID ?? "")
            if (!sid || !Array.isArray(event?.system)) return
            engine.noteStep(sid)
            const directive = takeDirective(sid)
            const texts = [...(directive ? [directive] : []), ...takeSystemInjection(sid)]
            for (const text of texts) event.system.push({ type: "text", text })
          } catch (err) {
            log("warn", "context hook body failed (ignored — model call proceeds)", err)
          }
        })
        regs.push(reg3)
      } catch (err) {
        log("warn", "context hook registration failed (consult directives will not be delivered)", err)
      }

      // --- 5) self-probe: prove the tool is actually registered ----------
      try {
        const tools = await ctx.tool.list()
        const listed = Array.isArray(tools) && tools.some((t: any) => String(t?.id ?? t?.name ?? "") === "advisor")
        if (editorSawAdvisor && listed) {
          log("info", `ready v${PLUGIN_VERSION} — tool=✓ advisor=${opts.advisor.providerID}/${opts.advisor.id} maxUses/task=${opts.maxUsesPerTask} advice=${opts.adviceTokenBudget}t context=${opts.transcriptBudgetTokens}t`)
        } else {
          log("error", `SELF-PROBE WEAK: editorSaw=${editorSawAdvisor} listed=${listed} — the tool may register without dispatching (host issue class #44788). Consults will warn if hooks never deliver.`)
        }
      } catch (err) {
        log("warn", "self-probe could not list tools", err)
      }

      return async () => {
        // Drain queued usage writes so a hot unload can't drop ledger entries,
        // then release every registration we own.
        await usageChain.catch(() => {})
        await Promise.allSettled(regs.map((r) => Promise.resolve().then(() => r.dispose())))
        log("info", `unloaded v${PLUGIN_VERSION}`)
      }
    },
  }
}
