/**
 * Runtime-safe #1890 Custom/Plugin Agent 4x Quota Auditor.
 * Extracted from scripts/cache-audit.mjs so runtime-installed scripts/quota-audit.mjs
 * can scan disk agents/*.md without pulling devtools dependencies.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stableSortObject } from "./stable-json.js";

const BLOCK_SCALAR_HEADER_RE = /^[|>](?:[-+]|[1-9]|[-+][1-9]|[1-9][-+])?(?:[ \t]+#.*)?$/;
const IGNORED_SKILL_AUX_DIRS = new Set(["__pycache__", "node_modules"]);

function compareAscii(a, b) {
  const sa = String(a ?? "");
  const sb = String(b ?? "");
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function getHomeDir() {
  return process.platform === "win32"
    ? process.env.USERPROFILE || process.env.HOME || os.homedir()
    : process.env.HOME || process.env.USERPROFILE || os.homedir();
}

function normalizePathKey(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function canonicalPathKey(p) {
  const resolved = path.resolve(p);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync(resolved);
  } catch {}
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function toPosixDisplay(p, baseDir = "") {
  if (baseDir) {
    const rel = path.relative(baseDir, p);
    if (rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !rel.startsWith("../") && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, "/");
    }
  }
  return String(p || "").replace(/\\/g, "/");
}

function scanQuotedScalar(text, startIdx, quote) {
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i];
    if (quote === '"') {
      if (ch === "\\") {
        if (i + 1 >= text.length) {
          return { closed: false, endIdx: text.length };
        }
        i += 2;
        continue;
      }
      if (ch === '"') {
        return { closed: true, endIdx: i + 1 };
      }
    } else if (ch === "'") {
      if (text[i + 1] === "'") {
        i += 2;
        continue;
      }
      return { closed: true, endIdx: i + 1 };
    }
    i += 1;
  }
  return { closed: false, endIdx: text.length };
}

function stripPlainInlineComment(val) {
  const idx = val.search(/[ \t]+#/);
  return idx === -1 ? val.trimEnd() : val.slice(0, idx).trimEnd();
}

function safeReadJson(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const stripped = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    return { ok: true, data: JSON.parse(stripped), error: null };
  } catch (err) {
    return { ok: false, data: null, error: err instanceof Error ? err.message : String(err) };
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function listMarkdownFiles(dir, maxDepth = 2) {
  if (!isDir(dir)) return [];
  const out = [];
  const walk = (cur, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => compareAscii(a.name, b.name));
    for (const ent of entries) {
      if (ent.name.startsWith(".") || IGNORED_SKILL_AUX_DIRS.has(ent.name.toLowerCase())) continue;
      const full = path.join(cur, ent.name);
      if (ent.isFile() && /\.md$/i.test(ent.name)) {
        out.push(full);
      } else if (ent.isDirectory() && depth < maxDepth) {
        walk(full, depth + 1);
      }
    }
  };
  walk(dir, 0);
  return out;
}

export function discoverPlugins(configDir, workspaceDir, { workspaceOnly = false } = {}) {
  const disabledSet = new Set();
  if (!workspaceOnly) {
    const cfgPath = path.join(configDir, "config.json");
    if (isFile(cfgPath)) {
      const parsed = safeReadJson(cfgPath);
      if (parsed.ok && parsed.data && typeof parsed.data.plugins === "object" && parsed.data.plugins !== null) {
        for (const [key, val] of Object.entries(parsed.data.plugins)) {
          if (val && typeof val === "object" && val.enabled === false) {
            disabledSet.add(key);
          }
        }
      }
    }
  }

  const activePlugins = [];
  const disabledPlugins = [];
  const seenPluginDirs = new Set();

  const scanRoot = (pluginsRoot, scopePrefix, checkDisabled) => {
    if (!isDir(pluginsRoot)) return;
    let entries;
    try {
      entries = fs.readdirSync(pluginsRoot, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => compareAscii(a.name, b.name));
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
      const dir = path.join(pluginsRoot, ent.name);
      const dirKey = normalizePathKey(dir);
      if (seenPluginDirs.has(dirKey)) continue;
      seenPluginDirs.add(dirKey);
      let pluginName = ent.name;
      const manifestCandidates = [
        path.join(dir, ".antigravity-plugin", "plugin.json"),
        path.join(dir, ".gemini-plugin", "plugin.json"),
        path.join(dir, "plugin.json")
      ];
      const manifestPath = manifestCandidates.find((p) => isFile(p)) || "";
      if (manifestPath) {
        const mf = safeReadJson(manifestPath);
        if (mf.ok && typeof mf.data?.name === "string" && mf.data.name.trim()) {
          pluginName = mf.data.name.trim();
        }
      }
      const isDisabled = checkDisabled && (disabledSet.has(ent.name) || disabledSet.has(pluginName));
      const record = {
        name: pluginName,
        dirName: ent.name,
        dir,
        scope: `${scopePrefix}:${pluginName}`
      };
      if (isDisabled) {
        disabledPlugins.push(record);
      } else {
        activePlugins.push(record);
      }
    }
  };

  if (!workspaceOnly) {
    scanRoot(path.join(configDir, "plugins"), "plugin", true);
  }
  scanRoot(path.join(workspaceDir, ".agents", "plugins"), "workspace-plugin", false);

  return { activePlugins, disabledPlugins };
}

export function listWorkspaceAncestorDirs(workspaceDir) {
  const start = path.resolve(workspaceDir);
  const chain = [start];
  let cur = start;
  let foundGit = false;
  try {
    if (fs.existsSync(path.join(cur, ".git"))) {
      foundGit = true;
    }
  } catch {}
  for (let depth = 0; !foundGit && depth < 10; depth++) {
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    chain.push(parent);
    try {
      if (fs.existsSync(path.join(parent, ".git"))) {
        foundGit = true;
        break;
      }
    } catch {}
    cur = parent;
  }
  return foundGit ? chain : [start];
}

export function parseAgentFrontmatterMeta(markdown) {
  const raw = String(markdown || "");
  const normalized = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const match = normalized.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/);
  if (!match) {
    return { hasFrontmatter: false, name: "", description: "" };
  }
  const lines = match[1].replace(/\r\n/g, "\n").split("\n");
  let name = "";
  let description = "";
  const parseScalar = (rawVal) => {
    const trimmed = String(rawVal || "").trim();
    if (!trimmed) return "";
    if (trimmed[0] === '"' || trimmed[0] === "'") {
      const q = trimmed[0];
      const res = scanQuotedScalar(trimmed, 1, q);
      if (res.closed) {
        const inner = trimmed.slice(1, res.endIdx - 1);
        return q === "'" ? inner.replace(/''/g, "'").trim() : inner.trim();
      }
      return trimmed.slice(1).trim();
    }
    return stripPlainInlineComment(trimmed).trim();
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^[ \t]/.test(line)) continue;
    const nameMatch = line.match(/^name[ \t]*:[ \t]*(.*)$/);
    if (nameMatch) {
      name = parseScalar(nameMatch[1]);
      continue;
    }
    const descMatch = line.match(/^description[ \t]*:[ \t]*(.*)$/);
    if (descMatch) {
      const rest = descMatch[1].trim();
      if (BLOCK_SCALAR_HEADER_RE.test(rest)) {
        const block = [];
        for (let j = i + 1; j < lines.length; j++) {
          if (/^[ \t]+/.test(lines[j])) {
            block.push(lines[j].trim());
            i = j;
          } else if (lines[j].trim() === "") {
            i = j;
          } else {
            break;
          }
        }
        description = block.join(" ").trim();
      } else {
        description = parseScalar(rest);
      }
    }
  }
  return { hasFrontmatter: true, name, description };
}

export function auditCustomAgents(configDir, workspaceDir, activePlugins, findings, { workspaceOnly = false } = {}) {
  const seen = new Set();
  const items = [];
  let activeCount = 0;
  let deprecatedCount = 0;

  const addAgentFile = (filePath, scope, target, pluginName = null) => {
    if (!isFile(filePath)) return;
    const key = canonicalPathKey(filePath);
    if (seen.has(key)) return;
    seen.add(key);

    let text;
    try {
      text = fs.readFileSync(filePath, "utf8");
    } catch {
      return;
    }
    const meta = parseAgentFrontmatterMeta(text);
    const agentName = meta.name || path.basename(filePath, path.extname(filePath));
    const description = meta.description || "";
    const deprecated = description.trim().startsWith("DEPRECATED");

    items.push({
      name: agentName,
      description,
      deprecated,
      scope,
      target,
      path: path.resolve(filePath),
      ...(pluginName ? { plugin: pluginName } : {})
    });

    if (deprecated) {
      deprecatedCount += 1;
      findings.push({
        severity: "info",
        category: "agents",
        code: "deprecated_custom_agent_placeholder",
        target,
        message: `Custom agent '${agentName}' is a DEPRECATED compatibility placeholder retained for self-update safety (still visible in host discovery; Antigravity 1.5.17+ charges ~4x quota for custom/plugin agents, #1890).`,
        recommendation: `Keep '${agentName}' uninvoked (use default Agent or built-in 'research' / 'self' at 1x quota) and remove it once the plugin's deprecation window completes.`
      });
    } else {
      activeCount += 1;
      findings.push({
        severity: "warn",
        category: "agents",
        code: "custom_agent_quota_multiplier",
        target,
        message: `Active custom/plugin agent '${agentName}' detected. Since Antigravity 1.5.17+ (#1890), custom and plugin agents (and their subagents) incur ~4x quota consumption compared to default or built-in agents.`,
        recommendation: `Move instructions to AGENTS.md / GEMINI.md or SKILL.md and switch to the default Agent or built-in 'self' / 'research' (1x standard quota) instead of '${agentName}'.`
      });
    }
  };

  // 1. Workspace custom agents & workspace plugins (walk up to repo .git root)
  const resolvedWorkspace = path.resolve(workspaceDir);
  const ancestorDirs = listWorkspaceAncestorDirs(workspaceDir);
  const formatWorkspaceRel = (filePath, dir) =>
    normalizePathKey(dir) === normalizePathKey(resolvedWorkspace)
      ? toPosixDisplay(filePath, resolvedWorkspace)
      : path.relative(resolvedWorkspace, filePath).replace(/\\/g, "/");

  for (const dir of ancestorDirs) {
    for (const f of listMarkdownFiles(path.join(dir, ".agents", "agents"), 2)) {
      addAgentFile(f, "workspace", `workspace:${formatWorkspaceRel(f, dir)}`);
    }
    for (const f of listMarkdownFiles(path.join(dir, ".gemini", "agents"), 2)) {
      addAgentFile(f, "workspace", `workspace:${formatWorkspaceRel(f, dir)}`);
    }
    for (const f of listMarkdownFiles(path.join(dir, ".agent", "agents"), 2)) {
      addAgentFile(f, "workspace-legacy", `workspace-legacy:${formatWorkspaceRel(f, dir)}`);
    }
    const wsPluginsRoot = path.join(dir, ".agents", "plugins");
    if (isDir(wsPluginsRoot)) {
      let entries = [];
      try {
        entries = fs.readdirSync(wsPluginsRoot, { withFileTypes: true });
      } catch {}
      entries.sort((a, b) => compareAscii(a.name, b.name));
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
        const pDir = path.join(wsPluginsRoot, ent.name);
        let pluginName = ent.name;
        for (const mfPath of [
          path.join(pDir, ".antigravity-plugin", "plugin.json"),
          path.join(pDir, ".gemini-plugin", "plugin.json"),
          path.join(pDir, "plugin.json")
        ]) {
          if (isFile(mfPath)) {
            const mf = safeReadJson(mfPath);
            if (mf.ok && typeof mf.data?.name === "string" && mf.data.name.trim()) {
              pluginName = mf.data.name.trim();
            }
            break;
          }
        }
        for (const f of listMarkdownFiles(path.join(pDir, "agents"), 2)) {
          const rel = toPosixDisplay(f, pDir);
          addAgentFile(f, `workspace-plugin:${pluginName}`, `workspace-plugin:${pluginName}/${rel}`, pluginName);
        }
      }
    }
  }

  // 2. Active plugins (global & workspace plugins already scoped by discoverPlugins)
  for (const plugin of activePlugins) {
    const isWorkspacePlugin = plugin.scope.startsWith("workspace-plugin:");
    if (workspaceOnly && !isWorkspacePlugin) continue;
    const prefix = isWorkspacePlugin ? "workspace-plugin" : "plugin";
    for (const f of listMarkdownFiles(path.join(plugin.dir, "agents"), 2)) {
      const rel = toPosixDisplay(f, plugin.dir);
      addAgentFile(f, plugin.scope, `${prefix}:${plugin.name}/${rel}`, plugin.name);
    }
  }

  // 3. Global standalone custom agents (~/.gemini/config/agents/*.md & ~/.agents/agents/*.md)
  if (!workspaceOnly) {
    for (const f of listMarkdownFiles(path.join(configDir, "agents"), 2)) {
      const rel = toPosixDisplay(f, configDir);
      addAgentFile(f, "global", `global:${rel}`);
    }
    const resolvedCfg = path.resolve(configDir);
    const cfgBase = path.basename(resolvedCfg).toLowerCase();
    const cfgParent = path.dirname(resolvedCfg);
    if (cfgBase === "config" && path.basename(cfgParent).toLowerCase() === ".gemini") {
      const homeRoot = path.dirname(cfgParent);
      for (const f of listMarkdownFiles(path.join(homeRoot, ".agents", "agents"), 2)) {
        const rel = toPosixDisplay(f, homeRoot);
        addAgentFile(f, "global", `global:${rel}`);
      }
    }
  }

  items.sort((a, b) => compareAscii(a.target, b.target) || compareAscii(a.path, b.path));

  return {
    agentCount: items.length,
    activeCount,
    deprecatedCount,
    items
  };
}

function severityRank(sev) {
  if (sev === "critical") return 0;
  if (sev === "warn") return 1;
  return 2;
}

export function sortFindings(findings) {
  return [...findings].sort((a, b) => {
    const sr = severityRank(a.severity) - severityRank(b.severity);
    if (sr !== 0) return sr;
    const cat = compareAscii(a.category, b.category);
    if (cat !== 0) return cat;
    const code = compareAscii(a.code, b.code);
    if (code !== 0) return code;
    return compareAscii(a.target, b.target);
  });
}

export function classifyFindingScopeGroup(finding, workspaceDir, { workspaceOnly = false } = {}) {
  if (finding?.scopeGroup === "workspace" || finding?.scopeGroup === "global") {
    return finding.scopeGroup;
  }
  const target = String(finding?.target || "");
  if (
    target.startsWith("workspace:") ||
    target.startsWith("workspace/") ||
    target.startsWith("workspace-plugin:") ||
    target.startsWith("workspace-legacy:")
  ) {
    return "workspace";
  }
  if (
    target.startsWith("global:") ||
    target.startsWith("global/") ||
    target.startsWith("global-legacy:") ||
    target.startsWith("plugin:") ||
    target === "safety-monitor"
  ) {
    return "global";
  }
  if (workspaceDir && target && path.isAbsolute(target)) {
    const wsKey = normalizePathKey(workspaceDir);
    const tKey = normalizePathKey(target);
    if (tKey === wsKey || tKey.startsWith(wsKey + path.sep)) {
      return "workspace";
    }
  }
  return workspaceOnly ? "workspace" : "global";
}

export function annotateFindingsScope(sortedFindings, workspaceDir, { workspaceOnly = false } = {}) {
  let workspaceCount = 0;
  let globalCount = 0;
  const tagged = sortedFindings.map((f) => {
    const scopeGroup = classifyFindingScopeGroup(f, workspaceDir, { workspaceOnly });
    if (scopeGroup === "workspace") workspaceCount += 1;
    else globalCount += 1;
    return { ...f, scopeGroup };
  });
  return {
    findings: tagged,
    findingsByScope: {
      workspace: workspaceCount,
      global: globalCount
    }
  };
}

export function auditCustomAgentsOnly(options = {}) {
  const workspace = path.resolve(options.workspace || process.cwd());
  const configDir = path.resolve(options.configDir || path.join(getHomeDir(), ".gemini", "config"));
  const workspaceOnly = Boolean(options.workspaceOnly);
  const findings = [];
  const { activePlugins } = discoverPlugins(configDir, workspace, { workspaceOnly });
  const customAgents = auditCustomAgents(configDir, workspace, activePlugins, findings, { workspaceOnly });
  const sortedRaw = sortFindings(findings);
  const { findings: sortedFindings, findingsByScope } = annotateFindingsScope(sortedRaw, workspace, { workspaceOnly });
  return stableSortObject({
    workspace,
    configDir,
    workspaceOnly,
    customAgents,
    findingsByScope,
    findings: sortedFindings
  });
}
