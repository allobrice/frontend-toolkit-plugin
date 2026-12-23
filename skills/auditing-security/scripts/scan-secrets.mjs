#!/usr/bin/env node
// Cherche des secrets dans un dossier, un diff ou l'historique git. Aucune dépendance ; gitleaks
// complète la détection s'il est dans le PATH. Lecture seule, aucun appel réseau.
//
// Usage :
//   node scan-secrets.mjs [chemin]                       fichiers suivis et non ignorés (défaut : .)
//   node scan-secrets.mjs [chemin] --diff <base>..<head> lignes ajoutées par le diff
//   node scan-secrets.mjs [chemin] --history             lignes ajoutées par tous les commits
//   node scan-secrets.mjs --context <context.json>       périmètre d'une revue reviewing-code
//   … --redact <fichier>                                 masque dans ce fichier les secrets trouvés
//   … --no-gitleaks                                      détection interne seule
//
// Sortie : JSON sur stdout. Une valeur trouvée n'y figure JAMAIS en clair : elle ne vit qu'en
// mémoire (champ non énumérable `value`), pour le masquage.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_BUFFER = 512 * 1024 * 1024;

// ---------- règles à format reconnaissable ----------
// `prefix` est la partie publique du format, seule partie affichée. `redact: false` : la valeur
// peut être publique par conception, on la signale sans la masquer partout.
const TOKEN_RULES = [
  { id: 'aws-access-key', label: 'Clé d’accès AWS', re: /\b(?:AKIA|ASIA)[A-Z2-7]{16}\b/g, prefix: 4 },
  { id: 'github-token', label: 'Token GitHub', re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, prefix: 4 },
  { id: 'github-fine-grained', label: 'Token GitHub (fine-grained)', re: /\bgithub_pat_[A-Za-z0-9_]{60,}\b/g, prefix: 11 },
  { id: 'gitlab-token', label: 'Token GitLab', re: /\bglpat-[\w-]{20,}/g, prefix: 6 },
  { id: 'npm-token', label: 'Token npm', re: /\bnpm_[A-Za-z0-9]{36}\b/g, prefix: 4 },
  { id: 'stripe-live', label: 'Clé secrète Stripe (live)', re: /\b[sr]k_live_[A-Za-z0-9]{16,}\b/g, prefix: 8 },
  { id: 'stripe-test', label: 'Clé secrète Stripe (test)', re: /\b[sr]k_test_[A-Za-z0-9]{16,}\b/g, prefix: 8 },
  { id: 'stripe-webhook', label: 'Secret de webhook Stripe', re: /\bwhsec_[A-Za-z0-9+/=]{24,}/g, prefix: 6 },
  { id: 'slack-token', label: 'Token Slack', re: /\bxox[abeoprs]-[A-Za-z0-9-]{20,}/g, prefix: 5 },
  { id: 'slack-webhook', label: 'Webhook Slack', re: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{16,}/g, prefix: 33 },
  { id: 'anthropic-key', label: 'Clé API Anthropic', re: /\bsk-ant-[\w-]{20,}/g, prefix: 7 },
  { id: 'openai-key', label: 'Clé API OpenAI', re: /\bsk-(?:(?:proj|svcacct|admin)-[\w-]{32,}|[A-Za-z0-9]{32,}\b)/g, prefix: 3 },
  { id: 'sendgrid-key', label: 'Clé API SendGrid', re: /\bSG\.[\w-]{22}\.[\w-]{43}/g, prefix: 3 },
  { id: 'google-oauth-secret', label: 'Secret client OAuth Google', re: /\bGOCSPX-[\w-]{28}/g, prefix: 7 },
  {
    id: 'google-api-key',
    label: 'Clé API Google (publique par conception côté navigateur : vérifier ses restrictions)',
    re: /\bAIza[\w-]{35}/g,
    prefix: 4,
    confidence: 'low',
    redact: false,
  },
  {
    id: 'private-key',
    label: 'Clé privée',
    // exige du contenu après l'en-tête : un code qui teste la présence de l'en-tête n'est pas une fuite
    re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----(?:\\[rn]|[\s"'`+,;])*(?:(?:Proc-Type|DEK-Info|Version|Comment):[^\n]*\s+)*[A-Za-z0-9+/=]{40,}(?:(?:\\[rn]|[\s"'`+,;])*[A-Za-z0-9+/=]{4,}(?![-:\w]))*/g,
    prefix: 0,
  },
  {
    id: 'jwt',
    label: 'JWT signé',
    re: /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{20,}/g,
    prefix: 3,
    confidence: 'medium',
  },
];

// ---------- règles contextuelles ----------
const URL_CREDENTIALS = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@'"`<>]{1,80}:([^\s/@'"`<>]{3,200})@[\w.-]+/gi;
const SECRET_NAME = '[\\w.-]{0,60}(?:passw(?:or)?d|passphrase|pwd|secret|api_?key|apikey|token|private_?key|access_?key|encryption_?key|credential)s?[\\w-]{0,30}';
// nom = 'valeur' | nom: "valeur" | 'nom' => 'valeur' | define('NOM', 'valeur') | const nom: string = '…'
const ASSIGN_QUOTED = new RegExp(
  `(${SECRET_NAME})['"\`]?\\]?\\s{0,20}(?:(?::\\s{0,5}[A-Za-z]{1,30}\\s{0,5})?=(?![=>])|=>|:|,)\\s{0,20}(['"\`])((?:(?!\\2)[^\\n\\\\]){6,300})\\2`,
  'gi',
);
const ASSIGN_BARE = new RegExp(`^[ \\t]*(?:export[ \\t]+|-[ \\t]+)?(${SECRET_NAME})[ \\t]*[=:][ \\t]*([^\\s'"\`#]{6,300})[ \\t]*(?:#.*)?$`, 'gim');
const PUBLIC_ENV = /\b(?:NUXT_PUBLIC|NEXT_PUBLIC|EXPO_PUBLIC|REACT_APP|VITE|VUE_APP)_\w*(?:SECRET|PRIVATE_KEY|PASSWORD|SERVICE_ROLE)\w*/g;

const BARE_FILE = /(^|\/)(\.env(\.[\w.-]+)?|[^/]+\.env|\.npmrc|\.netrc|\.my\.cnf|[^/]+\.(ya?ml|ini|cnf|conf|cfg|properties|toml))$/i;
const TEMPLATE_FILE = /\.(example|sample|template|dist|tpl)$|(^|\/)(env\.example|example\.env)$/i;
const ENV_FILE = /(^|\/)\.env(\.[\w.-]+)?$/i;
const KEY_FILE = /(\.(p12|pfx|jks|keystore|ppk)|(^|\/)id_(rsa|dsa|ecdsa|ed25519))$/i;
const TEST_FILE = /(^|\/)(tests?|__tests__|__mocks__|fixtures?|e2e|cypress)\/|\.(test|spec|stories|story)\.\w+$/i;
const DOC_FILE = /\.(md|mdx|rst|adoc|txt)$/i;
const SKIP_DIR = /(^|\/)(node_modules|\.git|vendor|\.nuxt|\.output|\.next)\//;
const SKIP_FILE =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|composer\.lock)$|\.(png|jpe?g|gif|webp|avif|ico|bmp|tiff?|svgz?|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|pdf|zip|gz|tgz|jar|exe|dll|so|dylib)$/i;

const PLACEHOLDER =
  /example|sample|placeholder|change.?me|replace|dummy|fake|redacted|masqu|your[_-]|votre|insert|todo|xxxx|\*{3,}|\.{3}|^<.*>$|^\[.*\]$|^(.)\1+$|^(?:foo|bar|test|null|undefined|true|false|none|string)$/i;
const REFERENCE = /\$\{|\{\{|\$\(|^\$|^%|^@|^process\.env|^import\.meta|^env\(|^getenv|^secrets?\.|^op:\/\/|^vault:|^!(?:ref|sub)/i;

function entropy(s) {
  const freq = {};
  for (const c of s) freq[c] = (freq[c] ?? 0) + 1;
  return -Object.values(freq).reduce((h, n) => h + (n / s.length) * Math.log2(n / s.length), 0);
}

// Vrai si une valeur littérale affectée à un nom sensible ressemble à un secret. Rend la confiance.
function literalConfidence(name, value) {
  if (/\s/.test(value) || PLACEHOLDER.test(value) || REFERENCE.test(value)) return null;
  if (/^(?:https?:)?\/{1,2}|^\.{0,2}\//.test(value) || /^[\w.-]+\([^)]*\)[;,]?$/.test(value)) return null;
  const isPassword = /passw(?:or)?d|passphrase|pwd/i.test(name);
  // route ou chemin (C_auth/reset/$1) : des segments, dont aucun n'a l'allure d'un bloc aléatoire
  if (value.includes('/') && !value.split('/').some((p) => p.length >= 12 && /\d/.test(p) && /[a-z]/.test(p) && /[A-Z]/.test(p)) && /^[a-z]+_?[\w-]*\//i.test(value) && !/^[^/]*\d/.test(value)) return null;
  // identifiants, clés i18n, noms de champ : auth.password.label, reset-token, X-CSRF-Token
  if (/^[A-Za-z]+(?:[._:-][A-Za-z]+)+$/.test(value)) return null;
  if (/passw(?:or)?d|secret|token|api_?key|credential/i.test(value) && !/\d/.test(value)) return null;
  const mixed = /\d/.test(value) && /[A-Za-z]/.test(value);
  if (mixed && value.length >= 16 && entropy(value) >= 3) return 'medium';
  if (isPassword && (mixed || /[^A-Za-z0-9]/.test(value) || value.length >= 8)) return 'low';
  if (mixed && value.length >= 8 && entropy(value) >= 2.5) return 'low';
  return null;
}

export function mask(value, prefix = 0) {
  return `${value.slice(0, prefix)}[MASQUÉ, ${value.length} car.]`;
}

// ---------- détection sur un bloc de texte ----------
// chunk = { path, text, lineOf(index de ligne 0-based) → numéro de ligne, commit? }
function detect(chunk) {
  const { path, text } = chunk;
  const hits = [];
  const taken = [];
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  const lineAt = (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return chunk.lineOf(lo);
  };
  const add = (offset, value, rule) => {
    const end = offset + value.length;
    if (taken.some(([s, e]) => offset < e && end > s)) return;
    taken.push([offset, end]);
    hits.push(makeHit(chunk, lineAt(offset), value, rule));
  };

  for (const rule of TOKEN_RULES)
    for (const m of text.matchAll(rule.re)) {
      if (rule.id !== 'private-key' && PLACEHOLDER.test(m[0])) continue;
      add(m.index, m[0], rule);
    }
  for (const m of text.matchAll(URL_CREDENTIALS)) {
    const pass = m[1];
    if (PLACEHOLDER.test(pass) || REFERENCE.test(pass) || /^(?:pass(?:word)?|pwd|secret)$/i.test(pass)) continue;
    add(m.index + m[0].lastIndexOf(`:${pass}@`) + 1, pass, {
      id: 'url-credentials', label: 'Identifiants dans une URL', confidence: 'medium',
    });
  }
  const assignments = [...text.matchAll(ASSIGN_QUOTED)].map((m) => ({ m, name: m[1], value: m[3], tail: 1 }));
  if (BARE_FILE.test(path))
    for (const m of text.matchAll(ASSIGN_BARE)) assignments.push({ m, name: m[1], value: m[2], tail: 0 });
  for (const { m, name, value } of assignments) {
    const confidence = literalConfidence(name, value);
    if (!confidence) continue;
    add(m.index + m[0].indexOf(value, name.length), value, {
      id: 'hardcoded-credential', label: `Valeur en dur affectée à « ${name.slice(0, 60)} »`, confidence,
    });
  }
  for (const m of text.matchAll(PUBLIC_ENV))
    hits.push(makeHit(chunk, lineAt(m.index), null, {
      id: 'public-env-secret', label: `Variable « ${m[0]} » exposée au navigateur par son préfixe`, confidence: 'medium',
    }));
  return hits;
}

function makeHit(chunk, line, value, rule) {
  const hit = {
    path: chunk.path,
    line,
    rule: rule.id,
    label: rule.label,
    masked: value == null ? null : mask(value, rule.prefix ?? 0),
    confidence: rule.confidence ?? 'high',
    ...(TEST_FILE.test(chunk.path) ? { test: true } : {}),
    ...(DOC_FILE.test(chunk.path) || TEMPLATE_FILE.test(chunk.path) ? { doc: true } : {}),
    ...(chunk.commit ? { commit: chunk.commit } : {}),
    engine: rule.engine ?? 'interne',
  };
  Object.defineProperty(hit, 'value', { value: rule.redact === false ? null : value, enumerable: false });
  return hit;
}

// Fichiers sensibles par leur seule présence dans le dépôt.
function detectFile(path) {
  const chunk = { path };
  if (KEY_FILE.test(path))
    return [makeHit(chunk, null, null, { id: 'key-file', label: 'Fichier de clé ou keystore dans le dépôt', confidence: 'medium' })];
  if (ENV_FILE.test(path) && !TEMPLATE_FILE.test(path))
    return [makeHit(chunk, null, null, { id: 'env-file', label: 'Fichier .env non ignoré par git : vérifier son contenu', confidence: 'low' })];
  return [];
}

// ---------- gitleaks (optionnel) ----------
// Tous les blocs passent par stdin en un seul appel : même périmètre que la détection interne, et la
// configuration ou le .gitleaksignore du dépôt audité (qui pourraient masquer une fuite) sont ignorés.
function runGitleaks(chunks) {
  if (!chunks.length) return { available: null, hits: [] };
  const index = [];
  const parts = [];
  for (const c of chunks) {
    const lines = c.text.split('\n');
    lines.forEach((_, i) => index.push([c, i]));
    parts.push(c.text);
  }
  const env = { ...process.env };
  delete env.GITLEAKS_CONFIG;
  delete env.GITLEAKS_CONFIG_TOML;
  const res = spawnSync(
    'gitleaks',
    ['stdin', '--no-banner', '--log-level', 'error', '--ignore-gitleaks-allow', '--exit-code', '0', '--report-format', 'json', '--report-path', '-'],
    { input: parts.join('\n'), cwd: tmpdir(), env, encoding: 'utf8', maxBuffer: MAX_BUFFER },
  );
  if (res.error?.code === 'ENOENT') return { available: false, hits: [] };
  // stderr n'est pas recopié : il pourrait contenir une valeur
  if (res.error || res.status !== 0) return { available: true, error: `gitleaks a échoué (code ${res.status ?? res.error.code})`, hits: [] };
  let report;
  try {
    report = JSON.parse(res.stdout.trim() || '[]') ?? [];
  } catch {
    return { available: true, error: 'gitleaks : rapport illisible', hits: [] };
  }
  const firstLine = parts.join('\n');
  const offsets = [0];
  for (let i = firstLine.indexOf('\n'); i !== -1; i = firstLine.indexOf('\n', i + 1)) offsets.push(i + 1);
  const hits = [];
  for (const r of report) {
    if (!r.Secret || PLACEHOLDER.test(r.Secret)) continue;
    // StartLine est relatif au flux ; on se recale sur la ligne qui contient vraiment la valeur
    const head = r.Secret.split('\n')[0];
    const lineText = (n) => firstLine.slice(offsets[n] ?? 0, (offsets[n + 1] ?? firstLine.length + 1) - 1);
    const n = [r.StartLine - 1, r.StartLine, r.StartLine - 2, r.StartLine + 1].find((k) => k >= 0 && k < index.length && lineText(k).includes(head));
    if (n === undefined) continue;
    const [chunk, i] = index[n];
    hits.push(makeHit(chunk, chunk.lineOf(i), r.Secret, {
      id: r.RuleID, label: `gitleaks : ${r.RuleID}`, confidence: 'medium', engine: 'gitleaks',
    }));
  }
  return { available: true, hits };
}

// ---------- sources ----------
const git = (root, ...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', maxBuffer: MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'] });
const DIFF_ARGS = ['--no-color', '--no-ext-diff', '--no-textconv', '--unified=0', '--src-prefix=a/', '--dst-prefix=b/'];

function wholeFile(path, text) {
  return { path, text, lineOf: (i) => i + 1 };
}

function listDir(target) {
  const abs = resolve(target);
  const isDir = statSync(abs).isDirectory();
  const cwd = isDir ? abs : dirname(abs);
  let root;
  let listed;
  try {
    root = git(cwd, 'rev-parse', '--show-toplevel').trim();
    // realpath : git rend un chemin résolu, relative() doit comparer des chemins résolus
    const rel = relative(root, realpathSync(abs)) || '.';
    listed = git(root, '--literal-pathspecs', 'ls-files', '-z', '-co', '--exclude-standard', '--', rel).split('\0');
  } catch {
    root = cwd;
    listed = isDir
      ? execFileSync('find', ['.', '(', '-name', 'node_modules', '-o', '-name', '.git', ')', '-prune', '-o', '-type', 'f', '-print0'], {
          cwd: root, encoding: 'utf8', maxBuffer: MAX_BUFFER,
        }).split('\0')
      : [basename(abs)];
  }
  return { root, paths: [...new Set(listed.filter(Boolean).map((p) => p.replace(/^\.\//, '')))] };
}

function dirChunks(target) {
  const { root, paths } = listDir(target);
  const chunks = [];
  const fileHits = [];
  const skipped = [];
  for (const p of paths) {
    if (SKIP_DIR.test(p) || SKIP_FILE.test(p)) continue;
    const abs = join(root, p);
    try {
      const st = lstatSync(abs);
      if (!st.isFile()) continue; // lien symbolique : il peut sortir du dépôt
      fileHits.push(...detectFile(p));
      if (st.size > MAX_FILE_BYTES) {
        skipped.push(p);
        continue;
      }
      const text = readFileSync(abs, 'utf8');
      if (!text.includes('\0')) chunks.push(wholeFile(p, text));
    } catch {
      /* fichier suivi mais supprimé de l'arbre de travail */
    }
  }
  return { chunks, fileHits, skipped };
}

// Accumule les lignes ajoutées d'un patch « -U0 », fichier par fichier.
function patchReader(onChunk) {
  let path = null;
  let commit = null;
  let lines = [];
  let numbers = [];
  let right = 0;
  let left = 0;
  let pendingRight = 0;
  const flush = () => {
    if (path && lines.length) {
      const nums = numbers;
      onChunk({ path, text: lines.join('\n'), lineOf: (i) => nums[i], ...(commit ? { commit } : {}) });
    }
    lines = [];
    numbers = [];
  };
  return {
    push(line) {
      // à l'intérieur d'un hunk, les compteurs de l'en-tête disent seuls ce qui est du contenu
      if (left > 0 || pendingRight > 0) {
        if (line.startsWith('+')) {
          lines.push(line.slice(1));
          numbers.push(right++);
          pendingRight--;
          return;
        }
        if (line.startsWith('-')) {
          left--;
          return;
        }
        if (line.startsWith('\\')) return;
      }
      const h = line.match(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (h) {
        left = h[1] === undefined ? 1 : Number(h[1]);
        right = Number(h[2]);
        pendingRight = h[3] === undefined ? 1 : Number(h[3]);
      } else if (line.startsWith('commit-sha ')) {
        flush();
        path = null;
        commit = line.slice(11, 23);
      } else if (line.startsWith('diff --git ')) {
        flush();
        path = null;
      } else if (line.startsWith('+++ ')) {
        const p = line.slice(4).replace(/\t$/, '');
        path = p === '/dev/null' ? null : p.replace(/^b\//, '');
        if (path && (SKIP_DIR.test(path) || SKIP_FILE.test(path))) path = null;
      }
    },
    flush,
  };
}

function assertRev(rev) {
  if (!rev || rev.startsWith('-')) throw new Error(`révision invalide « ${rev} »`);
  return rev;
}

function diffChunks(root, base, head, rel = '.') {
  const range = [assertRev(base), assertRev(head)];
  const chunks = [];
  const reader = patchReader((c) => chunks.push(c));
  for (const l of git(root, '-c', 'core.quotePath=false', 'diff', ...DIFF_ARGS, '-M', ...range, '--', rel).split('\n')) reader.push(l);
  reader.flush();
  const names = git(root, 'diff', '-z', '--name-only', '--diff-filter=AR', '-M', ...range, '--', rel).split('\0').filter(Boolean);
  return { chunks, fileHits: names.flatMap(detectFile), skipped: [] };
}

async function historyHits(root, rel, useGitleaks) {
  const chunks = [];
  const child = spawn(
    'git',
    ['-C', root, '-c', 'core.quotePath=false', 'log', '--all', '-p', '--format=commit-sha %H', ...DIFF_ARGS, '--', rel],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const done = new Promise((ok, ko) => {
    child.on('error', ko);
    child.on('close', ok);
  });
  const hits = [];
  // par lots, pour ne pas garder tout l'historique en mémoire
  let size = 0;
  let gl = { available: null };
  const drain = () => {
    for (const c of chunks) hits.push(...detect(c));
    if (useGitleaks && gl.available !== false && !gl.error) {
      const r = runGitleaks(chunks);
      hits.push(...r.hits);
      if (r.available !== null) gl = r;
    }
    chunks.length = 0;
    size = 0;
  };
  const reader = patchReader((c) => {
    if (c.text.length > MAX_FILE_BYTES) return;
    chunks.push(c);
    size += c.text.length;
  });
  for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    reader.push(line);
    if (size > 32 * 1024 * 1024) drain();
  }
  reader.flush();
  drain();
  if ((await done) !== 0) throw new Error('git log a échoué : historique incomplet');
  return { hits, gl };
}

// ---------- assemblage ----------
const RANK = { high: 0, medium: 1, low: 2 };
function dedupe(hits) {
  const seen = new Map();
  for (const h of hits) {
    // même valeur au même endroit (deux moteurs) ; dans l'historique, même valeur dans le même fichier
    const where = h.commit ? h.path : `${h.path}:${h.line}`;
    const same = [...(seen.get(where) ?? [])].find(
      (o) => (h.value && o.value && (o.value.includes(h.value) || h.value.includes(o.value))) || (!h.value && !o.value && o.rule === h.rule && o.label === h.label),
    );
    if (same) {
      if (h.commit) same.commit = h.commit; // git log va du plus récent au plus ancien : on garde l'introduction
      continue;
    }
    if (!seen.has(where)) seen.set(where, []);
    seen.get(where).push(h);
  }
  return [...seen.values()].flat().sort((a, b) => RANK[a.confidence] - RANK[b.confidence] || a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0));
}

// Plus de MAX_REPEAT candidats incertains de la même règle dans un fichier : le plus souvent des
// identifiants (clés Figma, hashes). On rend une seule entrée, avec toutes les lignes.
const MAX_REPEAT = 5;
function collapse(hits) {
  const groups = new Map();
  for (const h of hits) {
    const key = h.confidence === 'high' ? h : `${h.path}\0${h.rule}`;
    groups.set(key, [...(groups.get(key) ?? []), h]);
  }
  return [...groups.values()].flatMap((g) => {
    if (g.length <= MAX_REPEAT) return g;
    const one = { ...g[0], occurrences: g.length, lines: [...new Set(g.map((h) => h.line))] };
    Object.defineProperty(one, 'values', { value: g.map((h) => h.value), enumerable: false });
    return [one];
  });
}

function assemble(source, useGitleaks) {
  const hits = [...source.chunks.flatMap(detect), ...source.fileHits];
  const gl = useGitleaks ? runGitleaks(source.chunks) : { available: null, hits: [] };
  return report([...hits, ...gl.hits], gl, { files: new Set(source.chunks.map((c) => c.path)).size, skipped: source.skipped });
}

function report(hits, gl, extra) {
  return {
    ...extra,
    gitleaks: gl.error ?? (gl.available === false ? 'absent' : gl.available === null ? 'non utilisé' : 'utilisé'),
    findings: collapse(dedupe(hits)),
  };
}

export function scanPath(target, { gitleaks = true } = {}) {
  return assemble(dirChunks(target), gitleaks);
}

export function scanDiff(target, base, head, { gitleaks = true } = {}) {
  const root = git(target, 'rev-parse', '--show-toplevel').trim();
  return assemble(diffChunks(root, base, head, relative(root, realpathSync(resolve(target))) || '.'), gitleaks);
}

export async function scanHistory(target, { gitleaks = true } = {}) {
  const root = git(target, 'rev-parse', '--show-toplevel').trim();
  const { hits, gl } = await historyHits(root, relative(root, realpathSync(resolve(target))) || '.', gitleaks);
  return report(hits, gl, { history: true });
}

// Périmètre d'une revue reviewing-code, backend compris.
export function scanContext(ctx, opts) {
  return ctx.mode === 'pr' ? scanDiff(ctx.worktree, ctx.baseSha, ctx.headSha, opts) : scanPath(ctx.target.absPath, opts);
}

// ---------- masquage ----------
// Rend une fonction qui masque les valeurs trouvées par le scan et tout token au format reconnaissable.
export function redactor(findings = []) {
  const values = [...new Set(findings.flatMap((f) => f.values ?? [f.value]).filter((v) => v && v.length >= 6))].sort((a, b) => b.length - a.length);
  return (text) => {
    if (typeof text !== 'string') return text;
    let out = text;
    for (const v of values) out = out.split(v).join(mask(v));
    for (const r of TOKEN_RULES)
      if (r.redact !== false) out = out.replace(r.re, (m) => (PLACEHOLDER.test(m) && r.id !== 'private-key' ? m : mask(m, r.prefix)));
    return out;
  };
}

// Champs techniques, jamais masqués : un mot de passe banal peut être aussi un nom de dossier.
const STRUCTURAL = new Set(['path', 'id', 'ids', 'lens', 'severity', 'category', 'body_from', 'confidence']);
export function redactDeep(value, redact) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, redact));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, STRUCTURAL.has(k) ? v : redactDeep(v, redact)]));
  return value;
}

// ---------- CLI ----------
async function main(argv) {
  const opt = { gitleaks: true, target: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (argv[i + 1] === undefined) throw new Error(`${a} attend une valeur`);
      return argv[++i];
    };
    if (a === '--diff') opt.diff = next();
    else if (a === '--history') opt.history = true;
    else if (a === '--context') opt.context = next();
    else if (a === '--redact') opt.redact = next();
    else if (a === '--no-gitleaks') opt.gitleaks = false;
    else if (a.startsWith('-')) throw new Error(`option inconnue « ${a} »`);
    else if (opt.target === null) opt.target = a;
    else throw new Error(`argument en trop « ${a} »`);
  }
  if ([opt.context, opt.diff, opt.history].filter(Boolean).length > 1) throw new Error('--context, --diff et --history sont exclusifs');
  const target = opt.target ?? '.';
  let result;
  if (opt.context) result = scanContext(JSON.parse(readFileSync(opt.context, 'utf8')), opt);
  else if (opt.diff) {
    const m = opt.diff.match(/^(.+?)(\.{2,3})(.+)$/);
    if (!m) throw new Error('--diff attend <base>..<head>');
    const base = m[2] === '...' ? git(target, 'merge-base', assertRev(m[1]), assertRev(m[3])).trim() : m[1];
    result = scanDiff(target, base, m[3], opt);
  } else if (opt.history) result = await scanHistory(target, opt);
  else result = scanPath(target, opt);

  if (opt.redact) {
    const before = readFileSync(opt.redact, 'utf8');
    const after = redactor(result.findings)(before);
    if (after !== before) writeFileSync(opt.redact, after);
    console.log(after === before ? 'Aucune valeur à masquer.' : `Valeurs masquées dans ${opt.redact}`);
  } else console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).catch((e) => {
    console.error(`[scan-secrets] ERREUR : ${e.stderr || e.message}`);
    process.exit(1);
  });
