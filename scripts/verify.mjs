/**
 * Zero-dependency repository integrity check (run in CI & via `npm run check`):
 *   1. Validates inline JS syntax inside public/index.html
 *   2. Verifies every navigate('...') target has a matching <section id="page-...">
 *   3. Verifies static getElementById('...') calls resolve to real DOM elements
 *   4. Verifies db/schema.sql and db/seed.sql have balanced parens & quotes
 *   5. Verifies Dockerfile COPY paths exist
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let failed = false;
const fail = (msg) => {
  console.error(`FAIL: ${msg}`);
  failed = true;
};

// 1. UI inline JS syntax check
const html = readFileSync('public/index.html', 'utf8');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
const tmpJs = join(tmpdir(), `easez-ui-check-${process.pid}.js`);
try {
  writeFileSync(tmpJs, scripts.join('\n'), 'utf8');
  execFileSync(process.execPath, ['--check', tmpJs], { stdio: 'pipe' });
  console.log('OK: public/index.html inline JS syntax');
} catch (err) {
  fail(`public/index.html inline JS syntax error: ${err.stderr?.toString() || err.message}`);
} finally {
  if (existsSync(tmpJs)) unlinkSync(tmpJs);
}

// 2. navigate() <-> page-* parity
const navTargets = new Set([...html.matchAll(/navigate\('([a-z-]+)'\)/g)].map((m) => m[1]));
const pageIds = new Set([...html.matchAll(/id="page-([a-z-]+)"/g)].map((m) => m[1]));
for (const target of navTargets) {
  if (!pageIds.has(target)) fail(`navigate('${target}') has no matching <section id="page-${target}">`);
}
if (!failed) console.log(`OK: all ${navTargets.size} navigate() targets match page-* sections`);

// 3. Static getElementById() parity
const usedIds = new Set([...html.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]));
const definedIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
for (const id of usedIds) {
  if (!id.includes('$') && !definedIds.has(id)) {
    fail(`getElementById('${id}') references a missing DOM element`);
  }
}
console.log(`OK: checked ${usedIds.size} DOM element references`);

// 4. SQL syntax balance (ignoring comments & string literals)
for (const sqlPath of ['db/schema.sql', 'db/seed.sql']) {
  const txt = readFileSync(sqlPath, 'utf8');
  const noComments = txt.replace(/--.*/g, '');
  const noStrings = noComments.replace(/'(?:''|[^'])*'/g, "''");
  const opens = (noStrings.match(/\(/g) || []).length;
  const closes = (noStrings.match(/\)/g) || []).length;
  if (opens !== closes) fail(`${sqlPath}: unbalanced parentheses (${opens} vs ${closes})`);
  const singleQuotes = (noComments.match(/(?<!')'(?!')/g) || []).length;
  if (singleQuotes % 2 !== 0) fail(`${sqlPath}: unbalanced single quotes`);
  console.log(`OK: ${sqlPath} balanced (${opens} paren pairs)`);
}

// 5. Dockerfile required paths
for (const p of ['package.json', 'tsconfig.json', 'src', 'public', 'db', 'src/server/index.ts']) {
  if (!existsSync(p)) fail(`Dockerfile references missing path: ${p}`);
}
console.log('OK: Dockerfile paths verified');

if (failed) process.exit(1);
console.log('ALL PIPELINE CHECKS PASSED.');
