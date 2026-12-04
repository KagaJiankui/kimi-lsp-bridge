// End-to-end probe (not part of the default test suite): connects a real LSP
// through the daemon and exercises an actual query. Run manually:
//   node tests/e2e-lsp.mjs
'use strict';

import { LspDaemon } from '../src/engine/lsp-engine/daemon.mjs';
import { pathToUri } from '../src/lib/uri.mjs';
import fs from 'node:fs';

const root = process.cwd();
const README = pathToUri(root + '/README.md');

async function testMarksman() {
  const d = new LspDaemon({
    name: 'marksman', command: 'marksman', args: ['server'],
    rootPath: root, languageId: 'markdown',
    onLog: (l, m) => console.error(`[marksman][${l}] ${m}`),
  });
  await d.ensureStarted();
  console.log('marksman initialized; workspace.diagnostics =', d.client.supportsWorkspaceDiagnostic);

  const res = await d.withBusy(async (client) => {
    const text = fs.readFileSync('README.md', 'utf8');
    return client.didOpenAnd(README, text, async () => {
      const syms = await client.documentSymbol(README);
      return { symbolCount: (syms ?? []).length, first: (syms ?? [])[0]?.name };
    });
  });
  console.log('documentSymbol:', JSON.stringify(res));
  await d.shutdown();
  return res;
}

async function testRuff() {
  const d = new LspDaemon({
    name: 'ruff', command: 'ruff', args: ['server'],
    rootPath: root, languageId: 'python',
    onLog: (l, m) => console.error(`[ruff][${l}] ${m}`),
  });
  await d.ensureStarted();
  console.log('ruff initialized; workspace.diagnostics =', d.client.supportsWorkspaceDiagnostic);
  await d.shutdown();
  return true;
}

// Run the quickest probe (marksman). Uncomment others as needed.
try {
  await testMarksman();
  console.log('E2E marksman OK');
  process.exit(0);
} catch (e) {
  console.error('E2E FAILED:', e.message);
  process.exit(1);
}
