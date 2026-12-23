// node --test skills/auditing-security/scripts/scan-secrets.test.mjs
// Les faux secrets sont fabriqués à l'exécution : aucun n'est écrit dans ce fichier, sinon la
// protection de push de GitHub (et ce scanner) le signaleraient.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCAN = join(HERE, 'scan-secrets.mjs');
const REVIEW = join(HERE, '..', '..', 'reviewing-code', 'scripts');
const ALNUM = 'aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW0xYzC';
const chars = (n, seed = 0) => Array.from({ length: n }, (_, i) => ALNUM[(i * 7 + seed) % ALNUM.length]).join('');

const S = {
  aws: 'AKIA' + 'QWERTYUIPASDFGH2',
  github: 'ghp' + '_' + chars(36),
  stripe: 'sk' + '_live_' + chars(24, 3),
  jwt: ['eyJ' + chars(20), 'eyJ' + chars(30, 2), chars(40, 5)].join('.'),
  pem: `-----BEGIN RSA ${'PRIVATE'} KEY-----\n${chars(64, 1)}\n${chars(64, 9)}\n-----END RSA ${'PRIVATE'} KEY-----`,
  dbUrl: 'Zx9' + chars(12, 4),
  phpPassword: 'soleil' + '-Bleu42',
  envSecret: chars(32, 11),
  base64Slash: `${chars(18, 6)}/${chars(18, 2)}`,
  removed: 'ghp' + '_' + chars(36, 13),
};
const CLEAN = [
  "const token = ref('');",
  "const passwordLabel = 'auth.password.label';",
  "const apiKey = process.env.API_KEY;",
  'const secret = `${prefix}-${id}-abcdef123456`;',
  "const input = { type: 'password', password: 'password' };",
  "if (pem.includes('-----BEGIN PRIVATE KEY-----')) throw new Error('clé privée interdite ici');",
  "const csrfTokenHeader = 'X-CSRF-Token';",
  "const tokenUrl = 'https://api.exemple.fr/oauth2/token';",
  "const awsDoc = 'AKIAIOSFODNN7EXAMPLE';",
  "const API_TOKEN = 'your-token-here-123456';",
  "$route['auth_token'] = 'C_auth/check_token_v2/$1/$2';",
].join('\n');

let repo;
let out;
const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).trim();
const write = (p, c) => {
  mkdirSync(dirname(join(repo, p)), { recursive: true });
  writeFileSync(join(repo, p), c);
};
const run = (script, ...a) => {
  const r = spawnSync('node', [script, ...a], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  noLeak(r.stdout + r.stderr);
  return r.stdout;
};
const scan = (...a) => JSON.parse(run(SCAN, ...a));
const noLeak = (text) => {
  for (const [k, v] of Object.entries(S)) for (const part of v.split('\n').filter((l) => !l.startsWith('-----'))) assert.ok(!text.includes(part), `« ${k} » en clair`);
};
const has = (r, path, line, rule) => r.findings.some((f) => f.path === path && f.line === line && (!rule || f.rule === rule));

before(() => {
  repo = mkdtempSync(join(tmpdir(), 'secu-repo-'));
  out = mkdtempSync(join(tmpdir(), 'secu-out-'));
  git('init', '-q', '-b', 'main');
  write('src/clean.ts', CLEAN);
  write('src/old.ts', `export const t = '${S.removed}';\n`);
  write('composer.json', '{}');
  git('add', '-A');
  git('commit', '-qm', 'init');
  git('rm', '-q', 'src/old.ts');
  write('.gitignore', '.env.local\n');
  write('.env.local', `API_SECRET=${chars(32, 21)}\n`);
  write('src/api.ts', `// en-tête\nconst a = '${S.aws}';\nconst g = '${S.github}';\nconst s = '${S.stripe}';\nconst j = '${S.jwt}';\n`);
  write('src/slash.ts', `const apiSecret = '${S.base64Slash}';\n`);
  write('src/keys.json', JSON.stringify(Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`token_${i}`, chars(20, i)])), null, 1));
  write('src/pub.ts', 'export const k = import.meta.env.VITE_STRIPE_SECRET_KEY;\n');
  write('src/é à.ts', `const db = 'mysql://root:${S.dbUrl}@db.interne/app';\n`);
  write('certs/server.txt', `${S.pem}\n`);
  write('application/config/database.php', `<?php\n$db['default'] = array(\n  'password' => '${S.phpPassword}',\n);\n`);
  write('build/config/.env.prod', `APP_NAME=site\nAPP_SECRET=${S.envSecret}\n`);
  git('add', '-A');
  git('commit', '-qm', 'secrets');
});
after(() => [repo, out].forEach((d) => rmSync(d, { recursive: true, force: true })));

const assertAll = (r) => {
  for (const [p, l, rule] of [
    ['src/api.ts', 2, 'aws-access-key'], ['src/api.ts', 3, 'github-token'], ['src/api.ts', 4, 'stripe-live'], ['src/api.ts', 5, 'jwt'],
    ['src/pub.ts', 1, 'public-env-secret'], ['src/slash.ts', 1, 'hardcoded-credential'], ['src/é à.ts', 1, 'url-credentials'], ['certs/server.txt', 1, 'private-key'],
    ['application/config/database.php', 3, 'hardcoded-credential'], ['build/config/.env.prod', 2, 'hardcoded-credential'],
    ['build/config/.env.prod', null, 'env-file'],
  ]) assert.ok(has(r, p, l, rule), `${rule} attendu en ${p}:${l}`);
  assert.ok(!r.findings.some((f) => f.path === 'src/clean.ts'), 'leurre signalé');
  assert.ok(!r.findings.some((f) => f.path === '.env.local'), 'fichier ignoré par git signalé');
};

test('dossier : tout est trouvé, aucun leurre', () => assertAll(scan(repo)));
test('diff : seules les lignes ajoutées, aux bons numéros', () => {
  const r = scan(repo, '--diff', 'main~1..main');
  assertAll(r);
  assert.ok(!r.findings.some((f) => f.path === 'src/old.ts'));
});
test('historique : retrouve un secret supprimé, avec son commit', () => {
  const r = scan(repo, '--history');
  const f = r.findings.find((x) => x.path === 'src/old.ts');
  assert.equal(f?.commit, git('rev-parse', 'main~1').slice(0, 12));
});
test('--redact masque un rapport', () => {
  const file = join(out, 'rapport.md');
  writeFileSync(file, Object.values(S).slice(0, 8).join('\n\n'));
  run(SCAN, repo, '--redact', file);
  noLeak(readFileSync(file, 'utf8'));
});
test('répétitions regroupées par fichier, toutes masquées', () => {
  const hits = scan(repo).findings.filter((f) => f.path === 'src/keys.json' && f.engine === 'interne');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].occurrences, 8);
  const file = join(out, 'keys.md');
  writeFileSync(file, chars(20, 7));
  run(SCAN, repo, '--redact', file);
  assert.ok(!readFileSync(file, 'utf8').includes(chars(20, 7)));
});
test('révision en forme d’option refusée', () => {
  assert.notEqual(spawnSync('node', [SCAN, repo, '--diff', '--output=x..main']).status, 0);
});

const review = (mode, ctxFile) => {
  const ctx = JSON.parse(readFileSync(ctxFile, 'utf8'));
  noLeak(readFileSync(ctx.secretsFile, 'utf8'));
  const base = { severity: 'P0', confidence: 'high', title: 't' };
  writeFileSync(join(ctx.findingsDir, 'secu.json'), JSON.stringify({
    lens: 'secu', summary: '', strengths: [],
    findings: [
      { ...base, path: 'application/config/database.php', line: 3, category: 'secret', body: `Mot de passe ${S.phpPassword} en dur.` },
      { ...base, path: 'build/config/.env.prod', line: 2, category: 'secret', body: `Clé ${S.envSecret}` },
      { ...base, path: 'application/config/database.php', line: 9, category: 'security', body: 'faille PHP hors périmètre' },
      { ...base, path: 'src/api.ts', line: 3, category: 'secret', body: `Token ${S.github}`, suggestion: `const g = '${S.github}';` },
    ],
  }));
  writeFileSync(join(ctx.outDir, 'merge.json'), JSON.stringify({ override: { 'secu#3': { note: S.github } } }));
  run(join(REVIEW, 'consolidate.mjs'), ctxFile, '--propose');
  run(join(REVIEW, 'consolidate.mjs'), ctxFile, '--apply', join(ctx.outDir, 'merge.json'));
  if (mode === 'pr') run(join(REVIEW, 'post-review.mjs'), ctxFile, join(ctx.outDir, 'review.json'), '--dry-run');
  const { findings, dropped } = JSON.parse(readFileSync(join(ctx.outDir, 'consolidated.json'), 'utf8'));
  assert.equal(findings.length, 3);
  assert.deepEqual(dropped.map((d) => d.id), ['secu#2']);
  assert.ok(findings.every((f) => !f.suggestion));
  for (const f of readdirSync(ctx.outDir, { recursive: true, withFileTypes: true }))
    if (f.isFile() && f.name !== 'diff.patch') noLeak(readFileSync(join(f.parentPath, f.name), 'utf8'));
  return ctx;
};

test('reviewing-code -secu, mode dossier', () => {
  const ctxFile = run(join(REVIEW, 'prepare.mjs'), repo, '-secu', '--out', join(out, 'dir')).trim();
  review('dir', ctxFile);
});
test('reviewing-code -secu, mode PR (contexte simulé, dry-run)', () => {
  const o = join(out, 'pr');
  mkdirSync(join(o, 'findings'), { recursive: true });
  const ctx = {
    mode: 'pr', pr: { owner: 'o', repo: 'r', number: 1 }, worktree: repo, outDir: o, findingsDir: join(o, 'findings'),
    baseSha: git('rev-parse', 'main~1'), headSha: git('rev-parse', 'main'), commentableFile: join(o, 'commentable.json'),
    secretsFile: join(o, 'secrets.json'), excludedFiles: ['application/config/database.php'], files: [], lenses: ['secu'], stack: { skills: [] },
  };
  writeFileSync(ctx.commentableFile, JSON.stringify({ 'src/api.ts': [1, 2, 3, 4, 5] }));
  writeFileSync(join(o, 'context.json'), JSON.stringify(ctx));
  writeFileSync(ctx.secretsFile, run(SCAN, '--context', join(o, 'context.json')));
  review('pr', join(o, 'context.json'));
  const payload = JSON.parse(readFileSync(join(o, 'review-payload.json'), 'utf8'));
  assert.deepEqual(payload.comments.map((c) => c.path), ['src/api.ts']);
  assert.match(payload.body, /application\/config\/database\.php:3/);
});
test('sans -secu : pas de scan ni de lentille', () => {
  const ctxFile = run(join(REVIEW, 'prepare.mjs'), repo, '-seo', '--out', join(out, 'seo')).trim();
  const ctx = JSON.parse(readFileSync(ctxFile, 'utf8'));
  assert.equal(ctx.secretsFile, undefined);
  assert.ok(ctx.lenses.includes('seo') && !ctx.lenses.includes('secu'));
});
