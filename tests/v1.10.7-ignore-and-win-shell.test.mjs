import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  MAX_ANTIGRAVITY_IGNORE_BYTES,
  getAntigravityIgnoreFingerprint,
  isWorkspacePathIgnored,
  loadAntigravityIgnore,
  parseAntigravityIgnoreContent
} from "../context/lib/ignore-rules.js";
import { buildRepoHotspots, getCachedRepoHotspots } from "../context/lib/repo-skeleton.js";
import { ContextModeStore } from "../context/lib/store.js";
import { runBatchSearch, runChecks } from "../fast/mcp-server.mjs";
import { buildWorkspaceSnapshot } from "../fast/session-start.mjs";
import { inspectCommand } from "../hooks/pre-tool-use.mjs";

function makeTempDir(t, prefix = "agy-dart-v1107-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return dir;
}

test("ignore-rules: parses comments, escapes, trailing slash, root anchors, globs, negation, Chinese paths, and >64KB fail-open", (t) => {
  const matcher = parseAntigravityIgnoreContent(
    [
      "# Comment header",
      "\\#literal-hash.md",
      "\\!literal-bang.md",
      "trailing-space\\ ",
      "10-关于我/",
      "思想炼金炉全景图.canvas",
      "/Home.md",
      "_studio/shadow-play/",
      ".agents/_archived_skills/",
      "*.pyc",
      "logs/**",
      "draft-?.txt",
      "*.log",
      "!important.log",
      "build/*",
      "!build/keep.txt"
    ].join("\r\n"),
    { caseInsensitive: true }
  );

  assert.equal(matcher.hasRules, true);
  assert.equal(matcher.isIgnored("#literal-hash.md", false), true);
  assert.equal(matcher.isIgnored("!literal-bang.md", false), true);
  assert.equal(matcher.isIgnored("trailing-space ", false), true);
  assert.equal(matcher.isIgnored("trailing-space", false), false);

  // Directory-only trailing slash blocks directory and all descendants, leaves same-name file alone
  assert.equal(matcher.isIgnored("10-关于我", true), true);
  assert.equal(matcher.isIgnored("10-关于我/日记.md", false), true);
  assert.equal(matcher.isIgnored("10-关于我", false), false);
  assert.equal(matcher.isIgnored("思想炼金炉全景图.canvas", false), true);

  // Root-anchored vs nested
  assert.equal(matcher.isIgnored("Home.md", false), true);
  assert.equal(matcher.isIgnored("nested/Home.md", false), false);

  // Subtree ignore keeps sibling course folders intact
  assert.equal(matcher.isIgnored("_studio/shadow-play", true), true);
  assert.equal(matcher.isIgnored("_studio/shadow-play/src/utils/shadowPhysics.ts", false), true);
  assert.equal(matcher.isIgnored("_studio/courses/index.html", false), false);
  assert.equal(matcher.isIgnored(".agents/_archived_skills/old/SKILL.md", false), true);
  assert.equal(matcher.isIgnored(".agents/skills/manuscript-to-course/SKILL.md", false), false);

  // Wildcards and negation
  assert.equal(matcher.isIgnored("a/b/mod.pyc", false), true);
  assert.equal(matcher.isIgnored("logs/2026/app.txt", false), true);
  assert.equal(matcher.isIgnored("draft-1.txt", false), true);
  assert.equal(matcher.isIgnored("draft-12.txt", false), false);
  assert.equal(matcher.isIgnored("sub/debug.log", false), true);
  assert.equal(matcher.isIgnored("sub/important.log", false), false);
  assert.equal(matcher.isIgnored("build", true), false);
  assert.equal(matcher.isIgnored("build/temp.bin", false), true);
  assert.equal(matcher.isIgnored("build/keep.txt", false), false);

  // >64 KiB fail-open check
  const wsDir = makeTempDir(t, "agy-ignore-oversize-");
  const ignoreFile = path.join(wsDir, ".antigravityignore");
  fs.writeFileSync(ignoreFile, "a".repeat(MAX_ANTIGRAVITY_IGNORE_BYTES + 128), "utf8");
  const oversize = loadAntigravityIgnore(wsDir);
  assert.equal(oversize.hasRules, false);
  assert.equal(oversize.isIgnored("anything.txt", false), false);
  assert.equal(getAntigravityIgnoreFingerprint(wsDir), "");

  // Valid file load + workspace path helper
  fs.writeFileSync(ignoreFile, "10-关于我/\n_studio/shadow-play/\n", "utf8");
  const loaded = loadAntigravityIgnore(wsDir);
  assert.equal(loaded.hasRules, true);
  assert.ok(getAntigravityIgnoreFingerprint(wsDir).length > 0);
  assert.equal(isWorkspacePathIgnored(loaded, wsDir, path.join(wsDir, "10-关于我", "a.md"), false), true);
  assert.equal(isWorkspacePathIgnored(loaded, wsDir, path.join(wsDir, "_studio", "courses", "a.md"), false), false);
});

test("SessionStart snapshot and repo_cache hotspots respect .antigravityignore and invalidate stale cache", async (t) => {
  const wsDir = makeTempDir(t, "agy-ignore-snapshot-");
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ignore-db-"));
  const dbPath = path.join(dbDir, "context.db");
  let store = null;
  t.after(() => {
    if (store) {
      store.close();
      store = null;
    }
    fs.rmSync(dbDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  fs.mkdirSync(path.join(wsDir, "10-关于我"), { recursive: true });
  fs.writeFileSync(path.join(wsDir, "10-关于我", "note.md"), "# 个人笔记\n", "utf8");
  fs.writeFileSync(path.join(wsDir, "Home.md"), "# Home\n", "utf8");
  fs.writeFileSync(path.join(wsDir, "AGENTS.md"), "# Course rules\n", "utf8");
  fs.mkdirSync(path.join(wsDir, "_studio", "courses"), { recursive: true });
  fs.writeFileSync(path.join(wsDir, "_studio", "courses", "index.html"), "<html></html>\n", "utf8");

  // Create an ignored subproject with JS imports + package.json
  const shadowSrc = path.join(wsDir, "_studio", "shadow-play", "src");
  fs.mkdirSync(shadowSrc, { recursive: true });
  fs.writeFileSync(
    path.join(wsDir, "_studio", "shadow-play", "package.json"),
    JSON.stringify({ name: "shadow-play", scripts: { dev: "vite" } }),
    "utf8"
  );
  fs.writeFileSync(path.join(shadowSrc, "hub.ts"), "export const x = 1;\n", "utf8");
  fs.writeFileSync(path.join(shadowSrc, "a.ts"), 'import { x } from "./hub";\nexport const a = x;\n', "utf8");
  fs.writeFileSync(path.join(shadowSrc, "b.ts"), 'import { x } from "./hub";\nexport const b = x;\n', "utf8");

  store = new ContextModeStore({ dbPath });

  // 1. Without .antigravityignore: shadow-play hubs & personal dirs appear and get cached under nogit
  const beforeHotspots = getCachedRepoHotspots(wsDir, store, { maxFiles: 50, maxHubs: 5 });
  assert.match(beforeHotspots, /_studio\/shadow-play\/src\/hub\.ts/);

  // 2. Write .antigravityignore: snapshot hides personal dirs + shadow-play, and repo_cache invalidates immediately
  fs.writeFileSync(
    path.join(wsDir, ".antigravityignore"),
    ["10-关于我/", "Home.md", "_studio/shadow-play/"].join("\n"),
    "utf8"
  );

  const snapTop = await buildWorkspaceSnapshot(wsDir, { topLevelOnly: true, omitGit: true });
  assert.ok(snapTop.includes("_studio/"), snapTop);
  assert.ok(snapTop.includes("AGENTS.md"), snapTop);
  assert.equal(snapTop.includes("10-关于我"), false, snapTop);
  assert.equal(snapTop.includes("Home.md"), false, snapTop);

  const snapTwoLevels = await buildWorkspaceSnapshot(wsDir, { topLevelOnly: false, omitGit: true });
  assert.ok(snapTwoLevels.includes("courses/"), snapTwoLevels);
  assert.equal(snapTwoLevels.includes("shadow-play"), false, snapTwoLevels);

  const directHotspots = buildRepoHotspots(wsDir, { maxFiles: 50, maxHubs: 5 });
  assert.equal(directHotspots.summary, "");

  const afterHotspots = getCachedRepoHotspots(wsDir, store, { maxFiles: 50, maxHubs: 5 });
  assert.equal(afterHotspots, "");
});

test("batch_search enforces .antigravityignore across rg, Node fallback, glob, fuzzy, and cache invalidation", async (t) => {
  const wsDir = makeTempDir(t, "agy-ignore-search-");

  fs.mkdirSync(path.join(wsDir, "10-关于我"), { recursive: true });
  fs.mkdirSync(path.join(wsDir, "_studio", "shadow-play"), { recursive: true });
  fs.mkdirSync(path.join(wsDir, "_studio", "courses"), { recursive: true });
  fs.mkdirSync(path.join(wsDir, ".agents", "skills", "course-skill"), { recursive: true });
  fs.mkdirSync(path.join(wsDir, ".agents", "_archived_skills", "legacy-skill"), { recursive: true });

  fs.writeFileSync(path.join(wsDir, "10-关于我", "diary.md"), "造课锚点词 SECRET_PERSONAL\n", "utf8");
  fs.writeFileSync(path.join(wsDir, "Home.md"), "造课锚点词 HOME_DOC\n", "utf8");
  fs.writeFileSync(path.join(wsDir, "_studio", "shadow-play", "rig.ts"), "export const tag = '造课锚点词';\n", "utf8");
  fs.writeFileSync(path.join(wsDir, "_studio", "courses", "lesson01.md"), "造课锚点词 COURSE_LESSON\n", "utf8");
  fs.writeFileSync(path.join(wsDir, ".agents", "skills", "course-skill", "SKILL.md"), "造课锚点词 ACTIVE_SKILL\n", "utf8");
  fs.writeFileSync(
    path.join(wsDir, ".agents", "_archived_skills", "legacy-skill", "SKILL.md"),
    "造课锚点词 ARCHIVED_SKILL\n",
    "utf8"
  );

  // Prime cache BEFORE .antigravityignore exists
  const preSearch = await runBatchSearch({
    cwd: wsDir,
    queries: [{ type: "text", pattern: "造课锚点词" }]
  });
  assert.equal(preSearch.isError, false);
  assert.ok(preSearch.text.includes("10-关于我/diary.md"), preSearch.text);

  // Add .antigravityignore and verify immediate cache bust + consistent filtering across all 4 engines
  fs.writeFileSync(
    path.join(wsDir, ".antigravityignore"),
    ["10-关于我/", "Home.md", "_studio/shadow-play/", ".agents/_archived_skills/"].join("\n"),
    "utf8"
  );

  const rgRes = await runBatchSearch({
    cwd: wsDir,
    queries: [
      { type: "text", pattern: "造课锚点词" },
      { type: "glob", pattern: "**/*.md" },
      { type: "fuzzy", pattern: "SKILL" }
    ]
  });
  assert.equal(rgRes.isError, false, rgRes.text);
  assert.ok(rgRes.text.includes("_studio/courses/lesson01.md"), rgRes.text);
  assert.ok(rgRes.text.includes(".agents/skills/course-skill/SKILL.md"), rgRes.text);
  assert.equal(rgRes.text.includes("10-关于我"), false, rgRes.text);
  assert.equal(rgRes.text.includes("Home.md"), false, rgRes.text);
  assert.equal(rgRes.text.includes("shadow-play"), false, rgRes.text);
  assert.equal(rgRes.text.includes("_archived_skills"), false, rgRes.text);

  const nodeRes = await runBatchSearch(
    {
      cwd: wsDir,
      queries: [{ type: "regex", pattern: "造课锚点词\\s+[A-Z_]+" }]
    },
    { forceNodeFallback: true }
  );
  assert.equal(nodeRes.isError, false, nodeRes.text);
  assert.ok(nodeRes.text.includes("_studio/courses/lesson01.md"), nodeRes.text);
  assert.equal(nodeRes.text.includes("10-关于我"), false, nodeRes.text);
  assert.equal(nodeRes.text.includes("Home.md"), false, nodeRes.text);
  assert.equal(nodeRes.text.includes("shadow-play"), false, nodeRes.text);
  assert.equal(nodeRes.text.includes("_archived_skills"), false, nodeRes.text);
});

test(
  "Windows run_checks spawns native .exe directly for escaped quotes/pipes/redirection chars without creating dirty 6} files",
  { skip: process.platform !== "win32" },
  async (t) => {
    const cwd = makeTempDir(t, "agy-win-runchecks-");

    // 1. Node reproduction with escaped quotes + `|` + `>6}` inside double quotes
    const nodeCmd =
      'node -e "const m={\'001\':1234}; const s=`${\'001\'} | ${String(m[\'001\']).padStart(6)} | ${m[\'001\']>6}`; console.log(\\"row: \\" + s)"';
    const nodeRes = await runChecks({
      cwd,
      outputMode: "full",
      commands: [
        { name: "node-escaped-quotes", command: nodeCmd },
        { name: "cmd-chain-preserved", command: 'node -e "process.stdout.write(\'A\')" && node -e "process.stdout.write(\'B\')"' }
      ]
    });
    assert.equal(nodeRes.isError, false, nodeRes.text);
    assert.match(nodeRes.text, /row: 001 \|   1234 \| true/);
    assert.match(nodeRes.text, /AB/);
    assert.equal(fs.existsSync(path.join(cwd, "6}")), false);
    assert.deepEqual(fs.readdirSync(cwd), []);

    // 2. Exact Python f-string reproduction from incident cd08f24e (when python is installed)
    const pyProbe = spawnSync("python", ["--version"], { windowsHide: true, timeout: 3000 });
    if (!pyProbe.error && pyProbe.status === 0) {
      const pyCmd =
        'python -c "m={\'001\':{\'cleaned_chars\':1234,\'file\':\'001-第1课.md\'}}; [print(f\\"{i} | {m[i][\'cleaned_chars\']:>6} | {m[i][\'file\']}\\") for i in m]"';
      const pyRes = await runChecks({
        cwd,
        outputMode: "full",
        commands: [{ name: "py-fstring", command: pyCmd }]
      });
      assert.equal(pyRes.isError, false, pyRes.text);
      assert.match(pyRes.text, /001 \|   1234 \| 001-第1课\.md/);
      assert.equal(fs.existsSync(path.join(cwd, "6}")), false);
      assert.deepEqual(fs.readdirSync(cwd), []);
    }
  }
);

test("pre-tool-use inspectCommand allows PowerShell Measure-Object & captured loop variables while blocking raw dumps", (t) => {
  const cwd = makeTempDir(t, "agy-pre-ps-");
  const bigFile = path.join(cwd, "tracks234.txt");
  fs.writeFileSync(bigFile, "行内容测试\n".repeat(4000), "utf8"); // > 60 KB
  fs.writeFileSync(path.join(cwd, ".env"), "SECRET_KEY=123\n", "utf8");

  // Allowed: Measure-Object / measure / scalar .Count / .Length / captured PowerShell loop vars
  const allowedCommands = [
    `(Get-Content "${bigFile}" | Measure-Object -Line).Lines`,
    `Get-Content "${bigFile}" | measure -Line -Character`,
    `(Get-Content "${bigFile}").Count`,
    `Get-ChildItem "${cwd}" -Filter *.txt | ForEach-Object { $raw = (Get-Content $_.FullName -Raw); Write-Output "$($_.Name): $($raw.Length)" }`,
    `foreach ($f in $files) { (Get-Content $f | Measure-Object -Line).Lines }`,
    `Get-ChildItem *.md | % { if ((Get-Content $_ -Raw) -match '章节') { $_.Name } }`,
    `Get-ChildItem *.md | ForEach-Object { Get-Content $_.FullName | Select-String "关键词" }`
  ];

  for (const cmd of allowedCommands) {
    const res = inspectCommand({ commandLine: cmd, cwd, sessionId: "test-v1107" });
    assert.equal(res.shouldDeny, false, `Expected command to be allowed: ${cmd} (reason: ${res.reason})`);
  }

  // Denied: unbounded literal dumps, wildcards, uncaptured loop dumps, and sensitive files
  const deniedCommands = [
    `Get-Content "${bigFile}"`,
    `cat "${bigFile}"`,
    `Get-Content *.txt`,
    `Write-Output (Get-Content $f)`
  ];
  for (const cmd of deniedCommands) {
    const res = inspectCommand({ commandLine: cmd, cwd, sessionId: "test-v1107" });
    assert.equal(res.shouldDeny, true, `Expected command to be denied: ${cmd}`);
  }

  const sensRes = inspectCommand({
    commandLine: "Write-Output (Get-Content .env)",
    cwd,
    sessionId: "test-v1107",
    sensitiveGuardMode: "deny"
  });
  assert.equal(sensRes.shouldDeny, true);
});
