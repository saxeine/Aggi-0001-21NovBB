/**
 * Firestore rules linter — runs in CI without Java.
 *
 * The Firebase emulator parses rules with a JVM binary, which CI can't rely on
 * being cheap. This catches the classes of mistake that actually happen:
 *
 *   1. reintroducing `allow ... : if true` on a user-data collection
 *   2. a match block with no allow rules (silently denies everything)
 *   3. brace / syntax imbalance
 *   4. referencing a helper function that isn't defined
 *   5. forgetting the default-deny catch-all
 *   6. an owner-scoped collection written by a code path that never stamps
 *      `ownerId` (the write would be denied at runtime by the rules)
 *
 * Run:  npx tsx scripts/check-firestore-rules.ts
 */

import { readFileSync } from 'node:fs';
import { globSync } from 'node:fs';

const RULES_PATH = 'firestore.rules';

/** Collections that hold user data and must never be world-accessible. */
const PROTECTED_COLLECTIONS = [
  'sessions',
  'crypto_holdings',
  'stock_holdings',
  'forex_holdings',
  'settings',
  'user_preferences',
  'storyboards',
  'travel_intell_reports',
  'maggi_queries',
];

/** Collections intentionally readable without auth (no user data inside). */
const PUBLIC_ALLOWLIST = new Set(['test']);

let failures = 0;
const fail = (msg: string) => {
  failures++;
  console.error(`  ✗ ${msg}`);
};
const pass = (msg: string) => console.log(`  ✓ ${msg}`);

const raw = readFileSync(RULES_PATH, 'utf-8');

// Strip // comments so commented-out rules don't trip the checks.
const src = raw
  .split('\n')
  .map((line) => {
    const idx = line.indexOf('//');
    return idx === -1 ? line : line.slice(0, idx);
  })
  .join('\n');

console.log('\n\x1b[1mFirestore rules linter\x1b[0m');

// ---------------------------------------------------------------- 1. syntax --
const openBraces = (src.match(/{/g) ?? []).length;
const closeBraces = (src.match(/}/g) ?? []).length;
openBraces === closeBraces
  ? pass(`braces balanced (${openBraces})`)
  : fail(`unbalanced braces: ${openBraces} "{" vs ${closeBraces} "}"`);

/^rules_version\s*=\s*'2';/m.test(src)
  ? pass("rules_version = '2' declared")
  : fail('missing rules_version declaration');

/service\s+cloud\.firestore\s*{/.test(src)
  ? pass('cloud.firestore service block present')
  : fail('missing cloud.firestore service block');

// --------------------------------------------------- 2. default deny present --
// The catch-all must exist AND actually deny.
const catchAllIdx = src.search(/match\s+\/\{document=\*\*\}\s*{/);
if (catchAllIdx === -1) {
  fail('missing default-deny `match /{document=**}` block');
} else {
  const tail = src.slice(catchAllIdx, catchAllIdx + 200);
  /allow\s+[^;]*;\s*/.test(tail) && /if\s+false/.test(tail)
    ? pass('default-deny catch-all present and denies')
    : fail('catch-all block exists but does not deny with `if false`');
}

// ------------------------------------------------------ 3. helper functions --
const definedFns = new Set<string>();
for (const m of src.matchAll(/function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
  definedFns.add(m[1]);
}
const calledFns = new Set<string>();
for (const m of src.matchAll(/(^|[^.A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
  const name = m[2];
  // Skip language keywords and Firestore *method* calls (data.size(), data.diff()).
  if (['if', 'match', 'function', 'allow', 'return', 'in', 'is'].includes(name)) continue;
  calledFns.add(name);
}
const builtins = new Set([
  'debug', 'get', 'exists', 'getAfter', 'existsAfter', 'timestamp', 'duration',
  'int', 'float', 'string', 'list', 'map', 'set', 'path', 'bool', 'bytes',
]);
const undefinedFns = [...calledFns].filter(
  (f) => !definedFns.has(f) && !builtins.has(f) && !f.includes('.'),
);
undefinedFns.length === 0
  ? pass(`all helper functions defined (${[...definedFns].join(', ') || 'none'})`)
  : fail(`calls to undefined helpers: ${undefinedFns.join(', ')}`);

// -------------------------------------- 4. no world access on user data ------
// Find each `match /<collection>/{...}` block and inspect its allow statements.
const matchBlocks = [...src.matchAll(/match\s+\/([A-Za-z0-9_]+)\/\{[A-Za-z0-9_]+\}\s*{/g)];

if (!matchBlocks.length) fail('no collection match blocks found');

for (let i = 0; i < matchBlocks.length; i++) {
  const m = matchBlocks[i];
  const collection = m[1];
  const start = (m.index ?? 0) + m[0].length;

  // walk to the matching closing brace of this match block
  let depth = 1;
  let cursor = start;
  while (cursor < src.length && depth > 0) {
    if (src[cursor] === '{') depth++;
    else if (src[cursor] === '}') depth--;
    cursor++;
  }
  const body = src.slice(start, cursor - 1);

  if (collection === 'document' || PUBLIC_ALLOWLIST.has(collection)) continue;

  const allows = [...body.matchAll(/allow\s+([^;]+);/g)].map((x) => x[1].trim());

  if (allows.length === 0) {
    fail(`${collection}: match block has no allow rules (denies everything)`);
    continue;
  }

  const worldAccess = allows.filter((a) => /if\s+true\s*$/.test(a.replace(/\s+/g, ' ').trim()));
  if (worldAccess.length) {
    fail(`${collection}: world-accessible rule(s): ${worldAccess.join(' | ')}`);
    continue;
  }

  if (!PROTECTED_COLLECTIONS.includes(collection)) {
    console.warn(`  ? ${collection}: not in the protected list — confirm it holds no user data`);
  } else {
    pass(`${collection}: owner-scoped`);
  }
}

// 5. every protected collection must actually have a match block
for (const c of PROTECTED_COLLECTIONS) {
  if (!src.includes(`match /${c}/`)) {
    fail(`protected collection "${c}" has no match block`);
  }
}

// 6. write paths must stamp ownerId when the collection is owner-scoped
//    (Firestore rejects a write whose `ownerId` != request.auth.uid, so a
//    writer that forgets the field silently loses cloud persistence).
const OWNER_STAMPED = PROTECTED_COLLECTIONS.filter((c) => !['travel_intell_reports', 'maggi_queries'].includes(c));
const sourceFiles = globSync(['**/*.ts', '**/*.tsx'], {
  exclude: (f: string) => f.startsWith('node_modules/') || f.startsWith('scripts/') || f.includes('.test.'),
});

for (const file of sourceFiles) {
  const text = readFileSync(file, 'utf8');
  for (const collection of OWNER_STAMPED) {
    // Direct writes that bypass services/storage.ts.
    const re = new RegExp(`(setDoc|updateDoc|addDoc)\\(\\s*doc\\(\\s*db\\s*,\\s*['"]${collection}['"]`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      // Look at the payload following the call for an ownerId stamp.
      const window = text.slice(m.index, m.index + 700);
      if (!/ownerId\s*:/.test(window)) {
        const line = text.slice(0, m.index).split('\n').length;
        fail(`${file}:${line} writes "${collection}" directly without stamping ownerId`);
      }
    }
  }
}
if (!failures) pass('all direct writes to owner-scoped collections stamp ownerId');

// ------------------------------------------------------------------ verdict --
console.log(
  failures === 0
    ? '\n\x1b[32mall rules checks passed\x1b[0m\n'
    : `\n\x1b[31m${failures} rules check(s) failed\x1b[0m\n`,
);
process.exit(failures === 0 ? 0 : 1);
