import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { isHighReasoningModel } from "../context/lib/cache/profiles.js";
import { isHighReasoningModel as isHighReasoningFromLeaseCore } from "../context/lib/watchdog-lease-core.js";
import {
  CONFIG_DEFAULTS,
  formatEffectiveConfigLines,
  getConfigSnapshot,
  resetConfigCache
} from "../context/lib/config.js";
import { ContextModeStore } from "../context/lib/store.js";
import { createTools } from "../context/lib/tools.js";
import { evaluateCacheAlerts } from "../hooks/pre-invocation.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function makeMemoryStore() {
  const meta = new Map();
  return {
    getMeta(k, def = "") {
      return meta.has(k) ? meta.get(k) : def;
    },
    setMeta(k, v) {
      meta.set(k, String(v));
    },
    getTimedMeta(k, def = "") {
      return meta.has(k) ? meta.get(k) : def;
    },
    setTimedMeta(k, v) {
      meta.set(k, String(v));
    },
    deleteMeta(k) {
      meta.delete(k);
    },
    getUiLang() {
      return "en";
    },
    _meta: meta
  };
}

function makeDiag(overrides = {}) {
  return {
    turnsWithUsage: 3,
    inToolLoop: false,
    cachedTokensTotal: 0,
    uncachedInputTokensTotal: 20000,
    cacheCreationTokensTotal: 0,
    outputTokensTotal: 2000,
    thinkingTokensTotal: 40000,
    weightedHitRate: 0.9,
    currentContextTokens: 20000,
    watermark: "ok",
    warnTokens: 332800,
    criticalTokens: 409600,
    coldCompactTokens: 153600,
    modelProfile: { windowTokens: 512000, inputPer1M: 3.0 },
    currentModel: "Gemini 4 Neon (XHigh)",
    lastPlannerAt: "2026-11-28T10:00:00.000Z",
    ttlStatus: "warm",
    cacheTemperature: "warm",
    compactAdvice: "none",
    totalMediaCount: 0,
    loopWatch: { status: "ok" },
    ...overrides
  };
}

function runPreInvocation(payload, env = {}) {
  return spawnSync(process.execPath, [path.join(ROOT, "hooks", "pre-invocation.mjs")], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      AGY_DART_DISABLE_COMPILE_CACHE: "1",
      ...env
    }
  });
}

test("thinking-burn: evaluateCacheAlerts positive triggers, negative boundaries, single-shot debounce & EN/ZH copy", () => {
  // Re-export parity & extended high-reasoning codenames (argon / fable)
  assert.equal(isHighReasoningModel, isHighReasoningFromLeaseCore);
  assert.equal(isHighReasoningModel("gemini-4-argon"), true);
  assert.equal(isHighReasoningModel("claude-fable-5-2"), true);
  assert.equal(isHighReasoningModel("gemini-4-argon-low"), false);
  assert.equal(isHighReasoningModel("claude-fable-5-2-medium"), false);

  // 1. Positive EN trigger on Gemini 4 Neon (XHigh) + single-shot debounce
  {
    const store = makeMemoryStore();
    const diag = makeDiag();
    // input 20k * $3/1M = $0.06; output (2k+40k) * $15/1M = $0.63; total = $0.69; thinking = $0.60 (~87%)
    const alerts1 = evaluateCacheAlerts(diag, {
      sessionId: "tb-neon-en",
      store,
      lang: "en",
      nowMs: Date.parse("2026-11-28T10:00:00Z")
    });
    assert.equal(alerts1.length, 1);
    assert.match(alerts1[0], /Thinking tokens reached \*\*40k\*\*/);
    assert.match(alerts1[0], /\*\*87%\*\*/);
    assert.match(alerts1[0], /`Gemini 4 Neon \(XHigh\)`/);
    assert.equal(store.getTimedMeta("cache_alert:tb-neon-en:thinking_burn", ""), "1");

    // Second evaluation in same session is debounced
    const alerts2 = evaluateCacheAlerts(makeDiag({ thinkingTokensTotal: 80000 }), {
      sessionId: "tb-neon-en",
      store,
      lang: "en"
    });
    assert.equal(alerts2.length, 0);
  }

  // 2. Positive ZH trigger on claude-opus-5-5-high
  {
    const store = makeMemoryStore();
    const diag = makeDiag({
      currentModel: "claude-opus-5-5-high",
      uncachedInputTokensTotal: 30000,
      thinkingTokensTotal: 35000,
      outputTokensTotal: 1000
    });
    const alerts = evaluateCacheAlerts(diag, {
      sessionId: "tb-opus-zh",
      store,
      lang: "zh"
    });
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /思考 Token 已累计 \*\*35k tokens\*\*/);
    assert.match(alerts[0], /占本会话估算账单 \*\*\d+%\*\*/);
    assert.match(alerts[0], /`claude-opus-5-5-high`/);
  }

  // 3. Fallback to diag.estimatedInputCostUsd when all 3 input token counters are 0
  {
    const store = makeMemoryStore();
    const diag = makeDiag({
      uncachedInputTokensTotal: 0,
      cachedTokensTotal: 0,
      cacheCreationTokensTotal: 0,
      outputTokensTotal: 0,
      thinkingTokensTotal: 40000, // $0.60 on neon
      estimatedInputCostUsd: 0.40 // total = $1.00 => 60% share -> triggers
    });
    const alertsHit = evaluateCacheAlerts(diag, { sessionId: "tb-est-hit", store, lang: "en" });
    assert.equal(alertsHit.length, 1);
    assert.match(alertsHit[0], /\*\*60%\*\*/);

    const store2 = makeMemoryStore();
    const diagMiss = makeDiag({
      uncachedInputTokensTotal: 0,
      cachedTokensTotal: 0,
      cacheCreationTokensTotal: 0,
      outputTokensTotal: 0,
      thinkingTokensTotal: 40000, // $0.60 on neon
      estimatedInputCostUsd: 1.00 // total = $1.60 => 37.5% share < 60% -> suppressed
    });
    const alertsMiss = evaluateCacheAlerts(diagMiss, { sessionId: "tb-est-miss", store: store2, lang: "en" });
    assert.equal(alertsMiss.length, 0);
  }

  // 4. Negative boundaries: < 30000 tokens, < 60% share, lightweight models, background wakeup, flag off
  for (const [label, diagOverrides, opts] of [
    ["below_min_tokens", { thinkingTokensTotal: 29999 }, {}],
    ["below_min_share_pct", { uncachedInputTokensTotal: 400000, thinkingTokensTotal: 35000 }, {}],
    ["lightweight_hydrogen", { currentModel: "gemini-4-hydrogen" }, {}],
    ["lightweight_neon_low", { currentModel: "gemini-4-neon-low" }, {}],
    ["lightweight_sonnet", { currentModel: "claude-sonnet-4-6" }, {}],
    ["background_wakeup", {}, { isBackgroundWakeup: true }],
    ["flag_disabled", {}, { thinkingBurnAlert: false }]
  ]) {
    const store = makeMemoryStore();
    const alerts = evaluateCacheAlerts(makeDiag(diagOverrides), {
      sessionId: `tb-neg-${label}`,
      store,
      lang: "en",
      ...opts
    });
    assert.equal(alerts.length, 0, `Expected 0 alerts for ${label}, got: ${JSON.stringify(alerts)}`);
  }
});

test("thinking-burn: PreInvocation E2E spawnSync emits zero-prefix-pollution banner, debounces turn 2 & honors disable flags", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tb-hook-"));
  const dbPath = path.join(tmpDir, "context.db");
  const cfgPath = path.join(tmpDir, "config.json");
  const summaryDbPath = path.join(tmpDir, "missing-summaries.db");
  const txPath = path.join(tmpDir, "tx.jsonl");

  const nowMs = Date.now();
  const steps = [
    {
      type: "USER_INPUT",
      step_index: 0,
      created_at: new Date(nowMs - 20_000).toISOString(),
      content: "design the module"
    },
    {
      type: "PLANNER_RESPONSE",
      step_index: 1,
      created_at: new Date(nowMs - 10_000).toISOString(),
      model: "gemini-4-neon-xhigh",
      input_tokens: 15000,
      cache_read_tokens: 0,
      output_tokens: 1000,
      thinking_tokens: 45000
    }
  ];
  fs.writeFileSync(txPath, steps.map((s) => JSON.stringify(s)).join("\n") + "\n", "utf8");
  fs.writeFileSync(cfgPath, JSON.stringify({}), "utf8");

  const baseEnv = {
    AGY_DART_DB_PATH: dbPath,
    AGY_DART_CONFIG_PATH: cfgPath,
    AGY_DART_SUMMARY_DB_PATH: summaryDbPath,
    AGY_DART_LANG: "en",
    AGY_DART_CACHE_WATCH_INLINE_ALERTS: "1",
    AGY_DART_DISABLE_CACHE_WATCH_INLINE_ALERTS: "",
    AGY_DART_DISABLE_THINKING_BURN_ALERT: "",
    AGY_DART_DISABLE_CACHE_WATCH: ""
  };

  try {
    // 1. First turn emits zero-prefix-pollution UI-only banner with 0-byte stderr
    const r1 = runPreInvocation(
      {
        conversationId: "tb-e2e-conv-1",
        cwd: tmpDir,
        transcriptPath: txPath,
        invocationNum: 0,
        initialNumSteps: 2,
        lastUserInput: "proceed"
      },
      baseEnv
    );
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(Buffer.byteLength(r1.stderr || "", "utf8"), 0);
    const out1 = JSON.parse(r1.stdout.trim());
    assert.equal(out1.injectSteps?.length, 1);
    assert.equal(out1.injectSteps[0].systemMessage.systemMessage, "");
    const md1 = out1.injectSteps[0].systemMessage.metadata?.user_markdown || "";
    assert.match(md1, /Thinking tokens reached \*\*45k\*\*/);
    assert.match(md1, /`gemini-4-neon-xhigh`/);

    // 2. Second turn on same conversation is debounced -> `{}`
    const r2 = runPreInvocation(
      {
        conversationId: "tb-e2e-conv-1",
        cwd: tmpDir,
        transcriptPath: txPath,
        invocationNum: 0,
        initialNumSteps: 3,
        lastUserInput: "next turn"
      },
      baseEnv
    );
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(Buffer.byteLength(r2.stderr || "", "utf8"), 0);
    assert.equal(r2.stdout.trim(), "{}");

    // 3. Disabled via AGY_DART_DISABLE_THINKING_BURN_ALERT=1 -> `{}`
    const rDisableBurn = runPreInvocation(
      {
        conversationId: "tb-e2e-conv-disable-burn",
        cwd: tmpDir,
        transcriptPath: txPath,
        invocationNum: 0,
        initialNumSteps: 2,
        lastUserInput: "proceed"
      },
      { ...baseEnv, AGY_DART_DISABLE_THINKING_BURN_ALERT: "1" }
    );
    assert.equal(rDisableBurn.status, 0, rDisableBurn.stderr);
    assert.equal(Buffer.byteLength(rDisableBurn.stderr || "", "utf8"), 0);
    assert.equal(rDisableBurn.stdout.trim(), "{}");

    // 4. Disabled via AGY_DART_DISABLE_CACHE_WATCH=1 -> `{}`
    const rDisableWatch = runPreInvocation(
      {
        conversationId: "tb-e2e-conv-disable-watch",
        cwd: tmpDir,
        transcriptPath: txPath,
        invocationNum: 0,
        initialNumSteps: 2,
        lastUserInput: "proceed"
      },
      { ...baseEnv, AGY_DART_DISABLE_CACHE_WATCH: "1" }
    );
    assert.equal(rDisableWatch.status, 0, rDisableWatch.stderr);
    assert.equal(Buffer.byteLength(rDisableWatch.stderr || "", "utf8"), 0);
    assert.equal(rDisableWatch.stdout.trim(), "{}");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("thinking-burn: config defaults/env/clamping, formatEffectiveConfigLines & ctx_doctor (<= 8,400 B)", async () => {
  assert.equal(CONFIG_DEFAULTS.thinkingBurnAlert, true);
  assert.equal(CONFIG_DEFAULTS.thinkingBurnMinTokens, 30000);
  assert.equal(CONFIG_DEFAULTS.thinkingBurnMinCostSharePct, 60);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tb-cfg-"));
  const cfgPath = path.join(tmpDir, "config.json");
  const dbPath = path.join(tmpDir, "context.db");
  try {
    resetConfigCache();
    const defSnap = getConfigSnapshot({ configPath: path.join(tmpDir, "missing.json"), env: {} });
    assert.equal(defSnap.values.thinkingBurnAlert, true);
    assert.equal(defSnap.values.thinkingBurnMinTokens, 30000);
    assert.equal(defSnap.values.thinkingBurnMinCostSharePct, 60);
    const defLines = formatEffectiveConfigLines(defSnap).join("\n");
    assert.ok(
      defLines.includes("Thinking burn : enabled=true (flag=true [default], cacheWatch=true), minTokens=30000 (default), minCostShare=60% (default)"),
      `Unexpected Thinking burn doctor line:\n${defLines}`
    );

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        thinkingBurnAlert: false,
        thinkingBurnMinTokens: 50000,
        thinkingBurnMinCostSharePct: 75
      }),
      "utf8"
    );
    resetConfigCache();
    const cfgSnap = getConfigSnapshot({ configPath: cfgPath, env: {} });
    assert.equal(cfgSnap.values.thinkingBurnAlert, false);
    assert.equal(cfgSnap.sources.thinkingBurnAlert, "config");
    assert.equal(cfgSnap.values.thinkingBurnMinTokens, 50000);
    assert.equal(cfgSnap.values.thinkingBurnMinCostSharePct, 75);

    // Env overrides & clamping: minTokens [1000, 1000000], minCostSharePct [1, 100]
    const envSnap = getConfigSnapshot({
      configPath: cfgPath,
      env: {
        AGY_DART_THINKING_BURN_ALERT: "1",
        AGY_DART_THINKING_BURN_MIN_TOKENS: "50", // clamped to 1000
        AGY_DART_THINKING_BURN_MIN_COST_SHARE_PCT: "250" // clamped to 100
      }
    });
    assert.equal(envSnap.values.thinkingBurnAlert, true);
    assert.equal(envSnap.sources.thinkingBurnAlert, "env");
    assert.equal(envSnap.values.thinkingBurnMinTokens, 1000);
    assert.equal(envSnap.values.thinkingBurnMinCostSharePct, 100);

    const disableOverrideSnap = getConfigSnapshot({
      configPath: cfgPath,
      env: {
        AGY_DART_THINKING_BURN_ALERT: "1",
        AGY_DART_DISABLE_THINKING_BURN_ALERT: "1",
        AGY_DART_THINKING_BURN_MIN_TOKENS: "9999999" // clamped to 1000000
      }
    });
    assert.equal(disableOverrideSnap.values.thinkingBurnAlert, false);
    assert.equal(disableOverrideSnap.values.thinkingBurnMinTokens, 1000000);

    // ctx_doctor reporting & <= 8,400 B cap
    const store = new ContextModeStore({ dbPath });
    const prevCfgEnv = process.env.AGY_DART_CONFIG_PATH;
    process.env.AGY_DART_CONFIG_PATH = cfgPath;
    resetConfigCache();
    try {
      const tools = createTools({ store, getCwd: () => tmpDir, getSessionId: () => "tb-doctor-s1" });
      const doc = await tools.ctx_doctor({ cwd: tmpDir });
      assert.equal(doc.features.thinkingBurnAlertEnabled, false);
      assert.deepEqual(doc.thinkingBurn, {
        enabled: false,
        flag: false,
        minTokens: 50000,
        minCostSharePct: 75
      });
      const byteLen = Buffer.byteLength(JSON.stringify(doc, null, 2), "utf8");
      assert.ok(byteLen <= 8400, `ctx_doctor exceeded 8,400 B: ${byteLen}`);
    } finally {
      if (prevCfgEnv === undefined) delete process.env.AGY_DART_CONFIG_PATH;
      else process.env.AGY_DART_CONFIG_PATH = prevCfgEnv;
      resetConfigCache();
      store.close();
    }
  } finally {
    resetConfigCache();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
