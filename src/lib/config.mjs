// Config loader: reads `~/.kimi-code/lsp-bridge/config.yaml`, applies
// language-server defaults, and exposes typed accessors. Pure stdlib.
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parseYaml } from './yaml.mjs';

export const CONFIG_DIR = () => process.env.KIMI_CODE_HOME
  ? path.join(process.env.KIMI_CODE_HOME, 'lsp-bridge')
  : path.join(os.homedir(), '.kimi-code', 'lsp-bridge');

export const CONFIG_PATH = () => path.join(CONFIG_DIR(), 'config.yaml');

// Default server registry per language. `roles` map to LSP capabilities.
// `priority`: lower = preferred when multiple servers answer the same query.
export const DEFAULT_ENGINES = {
  python: {
    venv_auto: true,
    venv_path: '',
    servers: [
      { name: 'ty', command: 'ty', args: ['server'],
        roles: ['definition', 'type_definition', 'references', 'hover', 'diagnostics', 'type_inference'],
        priority: 1 },
      { name: 'ruff', command: 'ruff', args: ['server'],
        roles: ['lint', 'format', 'code_action'], priority: 2 },
    ],
    lint_default: 'ruff', format_default: 'ruff',
  },
  typescript: {
    servers: [
      { name: 'tsc', command: 'tsc', args: ['--lsp', '--stdio'],
        roles: ['definition', 'type_definition', 'references', 'hover', 'diagnostics', 'type_inference'],
        priority: 1 },
      { name: 'biome', command: 'biome', args: ['lsp-proxy'],
        roles: ['diagnostics', 'lint', 'format', 'code_action'], priority: 2 },
    ],
    lint_default: 'biome', format_default: 'biome',
  },
  rust: {
    servers: [
      { name: 'rust-analyzer', command: 'rust-analyzer', args: [],
        roles: ['all'], priority: 1, realtime_type_inference: true },
    ],
    lint_default: 'rust-analyzer', format_default: 'rust-analyzer',
  },
  markdown: {
    servers: [
      { name: 'marksman', command: 'marksman', args: ['server'],
        roles: ['definition', 'references', 'hover', 'completion'], priority: 1 },
      { name: 'rumdl', command: 'rumdl', args: ['server'],
        roles: ['lint', 'format'], priority: 2 },
    ],
    lint_default: 'rumdl', format_default: 'rumdl',
  },
};

export function emptyModelTriple() {
  return { endpoint: '', model: '', key: '' };
}

export function defaultConfig() {
  return {
    workspace_root: '',
    graph_db: 'kuzu',
    engines: deepClone(DEFAULT_ENGINES),
    models: {
      embedding: emptyModelTriple(),
      reranker: emptyModelTriple(),
      decision: emptyModelTriple(),
    },
    hook: {
      inject_timeout_ms: 1000,
      deep_rules: true,
      diagnostic_threshold: 0,
    },
  };
}

export function loadConfig(filePath = CONFIG_PATH()) {
  let user = {};
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    const parsed = parseYaml(text);
    user = parsed['lsp-bridge'] ?? parsed;
  } catch {
    user = {};
  }
  return mergeConfig(defaultConfig(), user);
}

export function mergeConfig(base, user) {
  const merged = deepClone(base);
  if (!user || typeof user !== 'object') return merged;

  // top-level overrides
  for (const k of ['workspace_root', 'graph_db']) {
    if (user[k] !== undefined) merged[k] = user[k];
  }
  if (user.models && typeof user.models === 'object') {
    for (const k of ['embedding', 'reranker', 'decision']) {
      if (user.models[k] && typeof user.models[k] === 'object') {
        merged.models[k] = { ...emptyModelTriple(), ...user.models[k] };
      }
    }
  }
  if (user.hook && typeof user.hook === 'object') {
    merged.hook = { ...merged.hook, ...user.hook };
  }
  // engines: merge per-language (replace server list if provided)
  if (user.engines && typeof user.engines === 'object') {
    for (const lang of Object.keys(user.engines)) {
      const u = user.engines[lang];
      const b = merged.engines[lang] ?? { servers: [] };
      if (u && typeof u === 'object') {
        merged.engines[lang] = {
          ...b,
          ...u,
          servers: Array.isArray(u.servers) ? u.servers : b.servers,
          lint_default: u.lint_default ?? b.lint_default,
          format_default: u.format_default ?? b.format_default,
        };
      }
    }
  }
  return merged;
}

export function serversFor(config, language, role) {
  const eng = config.engines?.[language];
  if (!eng?.servers) return [];
  const list = eng.servers
    .filter((s) => s.roles.includes(role) || s.roles.includes('all'))
    .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
  return list;
}

export function defaultServer(config, language, kind) {
  const eng = config.engines?.[language];
  const name = kind === 'lint' ? eng?.lint_default : eng?.format_default;
  if (name) {
    const s = eng.servers.find((x) => x.name === name);
    if (s) return s;
  }
  return serversFor(config, language, kind)[0] ?? null;
}

export function hasModelTriple(config, kind) {
  const m = config.models?.[kind];
  return Boolean(m && m.endpoint && m.model);
}

function deepClone(x) {
  return x === undefined ? undefined : JSON.parse(JSON.stringify(x));
}
