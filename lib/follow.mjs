// Following sources: a page can follow files in Cole's public repositories, so it is known the moment they change
// what the page was written from, and a quoted slice of a file can be kept word for word in step with it.
//
// Two forms, both plain text in the page, so a reader of the repository sees exactly what a reader of the site sees:
//
// - `follows:` in the frontmatter names the files a page was written from, with `at`, the commit of that repository
//   the page was last brought in step with. A followed file that differs at the head of the repository puts the page
//   behind; an agent then revises the prose from the difference (adaptPage keeps what it may not touch).
// - `<Excerpt repo path from to at hash>` wraps one fenced block that is a slice of one file. `hash` is the digest of
//   the block as it was last written from the source: a block that no longer matches it was edited in the wiki, and
//   is held, never overwritten, until someone says which of the two is right.
//
// Only repositories named in FOLLOW_REPOS can be followed, and the reader (lib/follow-reader.mjs) refuses one that is
// not public, so nothing private can reach a page by this road. Every change still goes out as a pull request through
// the same checks and the same public-safety lint as any other edit.
//
// Pure, apart from node's own hashing: no network, no file system, no parser. Shared by the site, the content checks,
// the MCP server and scripts/follow.mjs.
import { createHash } from 'node:crypto';

/** The repositories a page may follow: Cole's own, public ones. Adding one is a reviewed change to this file. */
export const FOLLOW_REPOS = [
  'coletebou/dx',
  'coletebou/drover',
  'coletebou/porchlight',
  'coletebou/tide',
  'coletebou/wiki',
  'coletebou/badland-brain',
  'coletebou/agent-skills',
];

export const SHA = /^[0-9a-f]{40}$/;
export const HASH = /^[0-9a-f]{16}$/;
export const MAX_FOLLOWS = 8;
export const MAX_PATHS = 16;
export const MAX_ANCHOR = 120;
export const MAX_EXCERPT_LINES = 120;
export const MAX_EXCERPT_BYTES = 8_000;
/**
 * An adaptation that changes more than this share of a page's words, and more than LARGE_WORDS of them, waits for a
 * person instead of merging itself. Bringing a page in step is a small edit; a rewrite is someone's to read first.
 */
export const LARGE_CHANGE = 0.3;
export const LARGE_WORDS = 40;

export class FollowError extends Error {
  constructor(message, details) {
    super(message);
    this.details = details;
  }
}

// ── The shape of a source ─────────────────────────────────────────────────────────────────────────────────────────

const SEGMENT = /^[A-Za-z0-9._@+*-]+$/;

/** What is wrong with a path in a followed repository, or null. A glob may use * within a name and ** as a whole name. */
export function pathProblem(p, { glob = false } = {}) {
  if (typeof p !== 'string' || !p) return 'a path must be text';
  if (p.length > 200) return `the path is ${p.length} characters, the most is 200`;
  for (const seg of p.split('/')) {
    if (!SEGMENT.test(seg)) return `"${p}" is not a path within a repository (letters, digits, . _ @ + - and / only)`;
    if (seg === '.' || seg === '..') return `"${p}" may not climb out of the repository`;
    if (seg.includes('*')) {
      if (!glob) return `"${p}": a single file is needed here, not a pattern`;
      if (seg.includes('**') && seg !== '**') return `"${p}": ** must be a whole name between slashes`;
    }
  }
  return null;
}

/** Problems with a page's `follows`, as messages; an empty list means it is valid. */
export function validateFollows(value) {
  const out = [];
  if (!Array.isArray(value) || !value.length) return ['follows must be a list of { repo, paths, at }'];
  if (value.length > MAX_FOLLOWS) out.push(`follows names ${value.length} repositories, the most is ${MAX_FOLLOWS}`);
  const seen = new Set();
  value.forEach((f, i) => {
    const at = `follows[${i}]`;
    if (!f || typeof f !== 'object' || Array.isArray(f)) return out.push(`${at} must be { repo, paths, at }`);
    for (const key of Object.keys(f)) if (!['repo', 'paths', 'at'].includes(key)) out.push(`${at} has an unknown key "${key}" (allowed: repo, paths, at)`);
    if (!FOLLOW_REPOS.includes(f.repo)) out.push(`${at}.repo must be one of ${FOLLOW_REPOS.join(', ')}`);
    else if (seen.has(f.repo)) out.push(`${at}.repo ${f.repo} is listed twice; put its paths in one entry`);
    seen.add(f.repo);
    if (!Array.isArray(f.paths) || !f.paths.length) out.push(`${at}.paths must list at least one file`);
    else {
      if (f.paths.length > MAX_PATHS) out.push(`${at}.paths lists ${f.paths.length} files, the most is ${MAX_PATHS}`);
      if (new Set(f.paths).size !== f.paths.length) out.push(`${at}.paths lists a file twice`);
      for (const p of f.paths) {
        const problem = pathProblem(p, { glob: true });
        if (problem) out.push(`${at}.paths: ${problem}`);
      }
    }
    if (typeof f.at !== 'string' || !SHA.test(f.at)) out.push(`${at}.at must be a full commit id (40 hexadecimal characters)`);
  });
  return out;
}

/** A glob as a regular expression: * is anything but a slash, ** (a whole name) is any number of names. */
export function globToRegExp(pattern) {
  const parts = pattern.split('/').map((seg) => (seg === '**' ? '\u0000' : seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')));
  const re = parts
    .join('/')
    .replace(/\u0000\//g, '(?:.*/)?')
    .replace(/\/\u0000/g, '(?:/.*)?')
    .replace(/\u0000/g, '.*');
  return new RegExp(`^${re}$`);
}

/** The files of a tree (path -> blob id) that any of the patterns names, in path order. */
export function matchPaths(patterns, tree) {
  const tests = patterns.map((p) => (p.includes('*') ? globToRegExp(p) : null));
  const out = new Map();
  for (const file of [...tree.keys()].sort()) {
    if (patterns.some((p, i) => (tests[i] ? tests[i].test(file) : p === file))) out.set(file, tree.get(file));
  }
  return out;
}

/** How the followed files changed between two trees: [{ path, status: 'modified' | 'added' | 'removed' }]. */
export function changedPaths(patterns, before, after) {
  const was = matchPaths(patterns, before);
  const is = matchPaths(patterns, after);
  const out = [];
  for (const [file, sha] of is) {
    if (!was.has(file)) out.push({ path: file, status: 'added' });
    else if (was.get(file) !== sha) out.push({ path: file, status: 'modified' });
  }
  for (const file of was.keys()) if (!is.has(file)) out.push({ path: file, status: 'removed' });
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

// ── Excerpts ──────────────────────────────────────────────────────────────────────────────────────────────────────

const lf = (text) => String(text).replace(/\r\n?/g, '\n');
const trimLines = (text) => lf(text).replace(/^(?:[ \t]*\n)+/, '').replace(/\s+$/, '');

/** The digest that says whether two slices are the same text: line endings and the blank lines at each end aside. */
export const digest = (text) => createHash('sha256').update(trimLines(text)).digest('hex').slice(0, 16);

/**
 * The slice of a file an excerpt quotes: from the one line that contains `from` up to, not including, the next line
 * that contains `to`. Without `from` it starts at the top; without `to` it runs to the end. Each anchor is plain text
 * found in a line, and `from` must be found in exactly one, so a slice never lands in the wrong place.
 * @returns {{ text: string, start: number, end: number }} the text and its first and last line, counted from 1
 */
export function sliceSource(text, { from, to } = {}) {
  const raw = lf(text);
  if (raw.includes('\u0000')) throw new FollowError('the file is not text');
  const lines = raw.split('\n');
  let start = 0;
  let end = lines.length;
  if (from) {
    const hits = lines.flatMap((l, i) => (l.includes(from) ? [i] : []));
    if (!hits.length) throw new FollowError(`no line of the file contains from="${from}"`);
    if (hits.length > 1) throw new FollowError(`${hits.length} lines of the file contain from="${from}"; name a line that occurs once`);
    start = hits[0];
  }
  if (to) {
    const stop = lines.findIndex((l, i) => i > start - (from ? 0 : 1) && l.includes(to));
    if (stop === -1) throw new FollowError(`no line ${from ? 'after the first' : 'of the file'} contains to="${to}"`);
    end = stop;
  }
  while (start < end && !lines[start].trim()) start++;
  while (end > start && !lines[end - 1].trim()) end--;
  if (start >= end) throw new FollowError('the slice is empty');
  const out = lines.slice(start, end).join('\n');
  if (end - start > MAX_EXCERPT_LINES) throw new FollowError(`the slice is ${end - start} lines, the most an excerpt holds is ${MAX_EXCERPT_LINES}; narrow it with from and to`);
  if (Buffer.byteLength(out, 'utf8') > MAX_EXCERPT_BYTES) throw new FollowError(`the slice is over ${MAX_EXCERPT_BYTES / 1000} kB; narrow it with from and to`);
  return { text: out, start: start + 1, end };
}

const LANGS = {
  sh: 'sh', bash: 'bash', zsh: 'zsh', toml: 'toml', json: 'json', jsonc: 'jsonc', yaml: 'yaml', yml: 'yaml', ini: 'ini',
  ts: 'ts', mts: 'ts', js: 'js', mjs: 'js', cjs: 'js', py: 'python', rb: 'ruby', swift: 'swift', hcl: 'hcl', tf: 'hcl',
  sql: 'sql', md: 'markdown', mdx: 'markdown', ps1: 'powershell',
};
/** The language a file's excerpt is fenced as, from its name; `text` when the name says nothing. */
export function langOf(path) {
  const name = String(path).split('/').pop().toLowerCase();
  if (/(^|[.-])tmux([.-]|$)/.test(name) && name.endsWith('.conf')) return 'tmux';
  if (/^\.?(zshrc|zshenv|zprofile)$/.test(name)) return 'zsh';
  if (/^\.?(bashrc|bash_profile|profile)$/.test(name)) return 'bash';
  if (/^\.?gitconfig(\.|$)/.test(name)) return 'ini';
  return LANGS[name.includes('.') ? name.split('.').pop() : ''] ?? 'text';
}

const EXCERPT_KEYS = ['repo', 'path', 'from', 'to', 'at', 'hash'];
const FENCE_OPEN = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})(.*)\r?$/;
const OPEN_TAG = /^<Excerpt((?:[ \t]+[A-Za-z]+="[^"\n]*")*)[ \t]*>[ \t]*$/;
const closes = (line, fence) => {
  const m = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/);
  return Boolean(m && m[1][0] === fence[0] && m[1].length >= fence.length);
};

/**
 * Every excerpt in a page's body, in order. An excerpt has one form, so that it can be found and rewritten without a
 * parser: the opening tag on one line with quoted attributes, a blank line, one fenced block, a blank line, the
 * closing tag. One that is not in that form comes back with `problem` set, and nothing else is trusted about it.
 * @returns {{ line: number, index: number, end: number, attrs: Record<string, string>, info: string, text: string, raw: string, problem?: string }[]}
 *   `line` is the opening tag's line within the body, counted from 1; `index` and `end` bound the whole block
 */
export function findExcerpts(body) {
  const lines = String(body).split('\n');
  const offsets = [];
  let at = 0;
  for (const l of lines) {
    offsets.push(at);
    at += l.length + 1;
  }
  const out = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      if (closes(line, fence)) fence = null;
      continue;
    }
    const open = line.match(FENCE_OPEN);
    if (open) {
      fence = open[1];
      continue;
    }
    if (!/^<Excerpt(?=[\s>/]|$)/.test(line)) continue;
    const item = { line: i + 1, index: offsets[i], end: offsets[i] + line.length, attrs: {}, info: '', text: '', raw: line };
    out.push(item);
    const tag = line.match(OPEN_TAG);
    if (!tag) {
      item.problem = 'write the opening <Excerpt ...> tag on one line, each attribute as name="value"';
      continue;
    }
    const names = [];
    for (const m of tag[1].matchAll(/([A-Za-z]+)="([^"\n]*)"/g)) {
      names.push(m[1]);
      item.attrs[m[1]] = m[2];
    }
    if (new Set(names).size !== names.length) {
      item.problem = '<Excerpt> gives an attribute twice';
      continue;
    }
    const start = lines[i + 1] === '' ? lines[i + 2]?.match(FENCE_OPEN) : null;
    if (!start) {
      item.problem = 'an <Excerpt> holds one fenced code block, with a blank line after the opening tag';
      continue;
    }
    let j = i + 3;
    while (j < lines.length && !closes(lines[j], start[1])) j++;
    if (j >= lines.length || lines[j + 1] !== '' || !/^<\/Excerpt>[ \t]*$/.test(lines[j + 2] ?? '')) {
      item.problem = 'an <Excerpt> holds one fenced code block and nothing else, with a blank line before </Excerpt>';
      continue;
    }
    item.info = start[2].trim();
    item.text = lines.slice(i + 3, j).join('\n');
    item.end = offsets[j + 2] + lines[j + 2].length;
    item.raw = String(body).slice(item.index, item.end);
    i = j + 2;
  }
  return out;
}

/** What is wrong with an excerpt's attributes, as messages. Which attributes exist is lib/mdx-safety.mjs's to say. */
export function excerptProblems(attrs) {
  const out = [];
  if (!FOLLOW_REPOS.includes(attrs.repo)) out.push(`<Excerpt repo="${attrs.repo ?? ''}"> must be one of ${FOLLOW_REPOS.join(', ')}`);
  const problem = pathProblem(attrs.path);
  if (problem) out.push(`<Excerpt path>: ${problem}`);
  for (const key of ['from', 'to']) {
    const v = attrs[key];
    if (v === undefined) continue;
    if (!v.trim()) out.push(`<Excerpt ${key}> is empty; leave it out, or give the text of a line`);
    else if (v.length > MAX_ANCHOR) out.push(`<Excerpt ${key}> is ${v.length} characters, the most is ${MAX_ANCHOR}`);
  }
  if (!SHA.test(attrs.at ?? '')) out.push('<Excerpt at> must be a full commit id (40 hexadecimal characters)');
  if (!HASH.test(attrs.hash ?? '')) out.push('<Excerpt hash> must be the 16-character digest read_source gives');
  return out;
}

/** An excerpt as it is written in a page. The fence is made longer than any run of backticks in the text. */
export function excerptBlock({ attrs, info, text }) {
  const body = trimLines(text);
  const longest = Math.max(2, ...(body.match(/`+/g) ?? []).map((r) => r.length));
  const fence = '`'.repeat(longest + 1);
  const tag = EXCERPT_KEYS.filter((k) => attrs[k] !== undefined && attrs[k] !== '').map((k) => `${k}="${attrs[k]}"`).join(' ');
  return `<Excerpt ${tag}>\n\n${fence}${info ?? ''}\n${body}\n${fence}\n\n</Excerpt>`;
}

/** A new excerpt of a slice just read from its source. */
export const newExcerpt = ({ repo, path, from, to, at, text, info }) =>
  excerptBlock({ attrs: { repo, path, from, to, at, hash: digest(text) }, info: info ?? langOf(path), text });

/**
 * Where an excerpt stands, given the slice of its source as it is now (or the reason there is none):
 * - `in-step`: the block is the source's text.
 * - `behind`: the source moved and the block is as the wiki last wrote it, so it can be rewritten.
 * - `held`: the block was edited in the wiki (it no longer matches its hash), and the source says something else.
 * - `broken`: the slice cannot be read: the file or an anchor is gone, or the block is malformed.
 */
export function excerptState(excerpt, slice) {
  if (excerpt.problem) return { state: 'broken', problem: excerpt.problem };
  const problems = excerptProblems(excerpt.attrs);
  if (problems.length) return { state: 'broken', problem: problems[0] };
  if (slice.error) return { state: 'broken', problem: slice.error };
  if (digest(excerpt.text) === digest(slice.text)) return { state: 'in-step' };
  if (digest(excerpt.text) !== excerpt.attrs.hash) return { state: 'held', problem: 'the block was edited in the wiki since it was last written from its source' };
  return { state: 'behind' };
}

// ── Writing a page ────────────────────────────────────────────────────────────────────────────────────────────────

// The same block lib/wikilinks.mjs bodyOf takes off a page, so offsets within the body agree with it.
const FRONTMATTER = /^(---\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/;
// A path is written bare only when YAML reads it back as the same text: not a number, not null or true, no @.
const YAML_WORD = /^(?:null|true|false|yes|no|on|off|y|n)$/i;
const flow = (p) => (/^\.?[A-Za-z][A-Za-z0-9._/+-]*$/.test(p) && !YAML_WORD.test(p) ? p : JSON.stringify(p));
// A commit id made only of digits (or digits, an e, digits) would be read back from YAML as a number.
const scalar = (sha) => (/^\d+(?:e\d+)?$/.test(sha) ? `"${sha}"` : sha);

/** The `follows` block as it is written in frontmatter. */
export const followsBlock = (follows) =>
  ['follows:', ...follows.flatMap((f) => [`  - repo: ${f.repo}`, `    paths: [${f.paths.map(flow).join(', ')}]`, `    at: ${scalar(f.at)}`])].join('\n');

/** A page's source with its `follows` set to this list (an empty list removes it). The rest is left as it was written. */
export function setFollows(source, follows) {
  const m = String(source).match(FRONTMATTER);
  if (!m) throw new FollowError('the page has no frontmatter');
  const lines = m[2].split(/\r?\n/);
  const start = lines.findIndex((l) => /^follows[ \t]*:/.test(l));
  let end = start;
  if (start !== -1) {
    end = start + 1;
    // The block runs through its indented lines and list items. A blank line or a comment at the margin belongs to
    // it only when more of the block comes after.
    const inBlock = (l) => /^[ \t]+\S/.test(l) || /^-(?:[ \t]|$)/.test(l);
    for (let i = start + 1; i < lines.length; i++) {
      if (inBlock(lines[i])) end = i + 1;
      else if (lines[i].trim() && !lines[i].startsWith('#')) break;
    }
  }
  const block = follows.length ? followsBlock(follows).split('\n') : [];
  const next = start === -1 ? [...lines, ...block] : [...lines.slice(0, start), ...block, ...lines.slice(end)];
  return `${m[1]}${next.join('\n')}${m[3]}${String(source).slice(m[0].length)}`;
}

/** A page's source with `updated` set to this day (YYYY-MM-DD). */
export function setUpdated(source, day) {
  const m = String(source).match(FRONTMATTER);
  if (!m) throw new FollowError('the page has no frontmatter');
  if (!/^updated[ \t]*:.*$/m.test(m[2])) throw new FollowError('the page has no updated date');
  return `${m[1]}${m[2].replace(/^updated[ \t]*:.*$/m, `updated: ${day}`)}${m[3]}${String(source).slice(m[0].length)}`;
}

const today = (now) => now.toISOString().slice(0, 10);

/**
 * A page with its excerpts that are behind rewritten from their sources. Excerpts in step, held or broken are left
 * exactly as they are.
 * @param {{ source: string }} page
 * @param {{ state: string, excerpt: object, slice?: { text: string }, head?: string }[]} states  one per excerpt, in order
 * @returns {{ content: string, refreshed: object[] } | null} null when nothing is behind
 */
export function refreshExcerpts(page, states, now = new Date()) {
  const behind = states.filter((s) => s.state === 'behind');
  if (!behind.length) return null;
  const m = String(page.source).match(FRONTMATTER);
  const offset = m ? m[0].length : 0;
  let content = String(page.source);
  // Last first, so the offsets of the excerpts before it stay true.
  for (const s of [...behind].sort((a, b) => b.excerpt.index - a.excerpt.index)) {
    const block = excerptBlock({ attrs: { ...s.excerpt.attrs, at: s.head, hash: digest(s.slice.text) }, info: s.excerpt.info, text: s.slice.text });
    content = content.slice(0, offset + s.excerpt.index) + block + content.slice(offset + s.excerpt.end);
  }
  return { content: setUpdated(content, today(now)), refreshed: behind.map((s) => s.excerpt) };
}

/** Settle a held excerpt: take the source's text, keep the page's text as the new agreed one, or stop following. */
export function resolveExcerpt(page, state, take, now = new Date()) {
  const m = String(page.source).match(FRONTMATTER);
  const offset = m ? m[0].length : 0;
  const { excerpt } = state;
  let block;
  if (take === 'source') {
    if (!state.slice?.text) throw new FollowError(`the source cannot be read (${state.problem ?? 'no slice'}); keep the page's text or unlink`);
    block = excerptBlock({ attrs: { ...excerpt.attrs, at: state.head, hash: digest(state.slice.text) }, info: excerpt.info, text: state.slice.text });
  } else if (take === 'page') {
    // The page's text stands. It is stamped as the agreed text, so it is held no longer and the next change of its
    // source replaces it as usual.
    block = excerptBlock({ attrs: { ...excerpt.attrs, at: state.head ?? excerpt.attrs.at, hash: digest(excerpt.text) }, info: excerpt.info, text: excerpt.text });
  } else if (take === 'unlink') {
    const longest = Math.max(2, ...(excerpt.text.match(/`+/g) ?? []).map((r) => r.length));
    const fence = '`'.repeat(longest + 1);
    block = `${fence}${excerpt.info}\n${excerpt.text}\n${fence}`;
  } else throw new FollowError('take must be "source", "page" or "unlink"');
  const content = String(page.source).slice(0, offset + excerpt.index) + block + String(page.source).slice(offset + excerpt.end);
  if (content === page.source) throw new FollowError('that leaves the excerpt exactly as it is');
  return setUpdated(content, today(now));
}

// ── Adapting prose ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * What an adaptation may not touch, read from the page as MDX reads it: Cole's own opinions, excerpts (the sync owns
 * them), prices and drawings, each as its exact source text. It is the parsed page that is asked, not the text: a
 * component named in a comment or in code is not one, and one written with odd spacing still is.
 * @param {(body: string) => object} parseMdx  MDX parser returning an mdast tree with positions; throws on bad MDX
 */
export function protectedParts(body, parseMdx) {
  const text = String(body);
  const parts = { takes: [], excerpts: [], tags: [] };
  const walk = (node) => {
    if ((node.type === 'mdxJsxFlowElement' || node.type === 'mdxJsxTextElement') && node.name) {
      const raw = text.slice(node.position.start.offset, node.position.end.offset);
      if (node.name === 'ColesTake') parts.takes.push(raw);
      else if (node.name === 'Excerpt') parts.excerpts.push(raw);
      else if (node.name === 'Price' || node.name === 'Diagram') parts.tags.push(raw);
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(parseMdx(text));
  parts.tags.sort();
  return parts;
}

/** The longest run of words two texts share, in order (their longest common subsequence). */
function sharedWords(a, b) {
  if (!a.length || !b.length) return 0;
  let prev = new Uint32Array(b.length + 1);
  let row = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) row[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], row[j - 1]);
    [prev, row] = [row, prev];
  }
  return prev[b.length];
}

/**
 * How much of a page an edit changes: the share of its words (0 none, 1 every one) and how many. Words are compared
 * in order, so moving every sentence is a change, and re-wrapping a paragraph is not.
 */
export function changeOf(before, after) {
  const words = (text) => lf(text).split(/\s+/).filter(Boolean);
  const a = words(before);
  const b = words(after);
  if (!a.length && !b.length) return { ratio: 0, words: 0 };
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  // Too much between them to compare word by word: counted as all changed, which errs toward a person reading it.
  const same = head + tail + (midA.length * midB.length > 40_000_000 ? 0 : sharedWords(midA, midB));
  return { ratio: 1 - (2 * same) / (a.length + b.length), words: a.length + b.length - 2 * same };
}
export const changeRatio = (before, after) => changeOf(before, after).ratio;

/**
 * What changed between two versions of a file, line by line, as hunks in the unified form (`@@ -start,count
 * +start,count @@`, then lines marked ' ', '-' or '+'). '' when nothing changed. null when the two differ in too many
 * lines to compare (the product of the differing stretches is over `max`): the caller then has no difference to show.
 * GitHub leaves the patch out of a large comparison, and this stands in for it.
 */
export function lineDiff(before, after, { context = 2, max = 16_000_000 } = {}) {
  const lines = (text) => {
    const out = lf(text).split('\n');
    if (out.at(-1) === '') out.pop();
    return out;
  };
  const a = lines(before);
  const b = lines(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const n = a.length - head - tail;
  const m = b.length - head - tail;
  if (!n && !m) return '';
  if (n * m > max || n > 65_000 || m > 65_000) return null;
  // The longest run of lines the two middles share, in order: what is not in it was removed or added.
  const w = m + 1;
  const t = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) t[i * w + j] = a[head + i] === b[head + j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
  }
  const ops = a.slice(0, head).map((text) => [' ', text]);
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[head + i] === b[head + j]) {
      ops.push([' ', a[head + i]]);
      i++;
      j++;
    } else if (j >= m || (i < n && t[(i + 1) * w + j] >= t[i * w + j + 1])) ops.push(['-', a[head + i++]]);
    else ops.push(['+', b[head + j++]]);
  }
  for (const text of a.slice(a.length - tail)) ops.push([' ', text]);
  const near = new Uint8Array(ops.length);
  ops.forEach(([op], k) => {
    if (op !== ' ') for (let x = Math.max(0, k - context); x <= Math.min(ops.length - 1, k + context); x++) near[x] = 1;
  });
  const out = [];
  let la = 1;
  let lb = 1;
  for (let k = 0; k < ops.length; ) {
    if (!near[k]) {
      la++;
      lb++;
      k++;
      continue;
    }
    const body = [];
    const start = [la, lb];
    for (; k < ops.length && near[k]; k++) {
      const [op, text] = ops[k];
      body.push(`${op}${text}`);
      if (op !== '+') la++;
      if (op !== '-') lb++;
    }
    const span = (from, to) => `${to - from ? from : from - 1},${to - from}`;
    out.push(`@@ -${span(start[0], la)} +${span(start[1], lb)} @@`, ...body);
  }
  return out.join('\n');
}

/**
 * Bring a page in step with what it follows: the body an agent revised from the sources' difference (or the same body,
 * when nothing in the difference touches the page), with each `at` moved to the commit it was revised against.
 * The revision is refused when it touches what an adaptation may not: a <ColesTake>, an <Excerpt>, a price or a
 * drawing. `large` says the body changed so much that a person should read it before it is published.
 * @param {{ source: string, body: string, data: { follows?: object[] } }} page
 * @param {{ body?: string, heads: Map<string, string>, now?: Date, parseMdx?: (body: string) => object }} o
 *   heads: repo -> the commit revised against; parseMdx is needed whenever a body is given
 */
export function adaptPage(page, { body, heads, now = new Date(), parseMdx }) {
  const follows = page.data?.follows ?? [];
  if (!follows.length) throw new FollowError('the page follows nothing');
  const moved = follows.map((f) => ({ repo: f.repo, paths: f.paths, at: heads.get(f.repo) ?? f.at }));
  if (moved.some((f) => !SHA.test(f.at))) throw new FollowError('a commit to move to is not a full commit id');
  const m = String(page.source).match(FRONTMATTER);
  const head = m[0];
  const oldBody = String(page.source).slice(head.length);
  let next = oldBody;
  if (body !== undefined) {
    const revised = lf(body).replace(/^(?:[ \t]*\n)+/, '').replace(/\s+$/, '');
    if (!revised) throw new FollowError('the revised body is empty');
    if (/^---[ \t]*$/m.test(revised.split('\n')[0])) throw new FollowError('give the body only, without the frontmatter');
    next = `${oldBody.match(/^(?:[ \t]*\n)*/)[0]}${revised}\n`;
    if (!parseMdx) throw new FollowError('a revision cannot be checked without an MDX parser');
    let was;
    let is;
    try {
      was = protectedParts(oldBody, parseMdx);
      is = protectedParts(next, parseMdx);
    } catch (error) {
      throw new FollowError(`the page does not parse as MDX: ${error.reason ?? error.message}`);
    }
    const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
    const broken = [];
    if (!same(was.takes, is.takes)) broken.push('a <ColesTake> was changed, added or removed: Cole\'s own opinions are never rewritten by an adaptation');
    if (!same(was.excerpts, is.excerpts)) broken.push('an <Excerpt> was changed, added or removed: excerpts are rewritten only from their sources (sync_sources)');
    if (!same(was.tags, is.tags)) broken.push('a <Price> or <Diagram> was changed, added or removed: propose that as an ordinary edit');
    if (broken.length) throw new FollowError('the revision touches what an adaptation may not', broken);
  }
  const changed = next !== oldBody;
  let content = setFollows(`${head}${next}`, moved);
  if (changed) content = setUpdated(content, today(now));
  const change = changeOf(oldBody, next);
  return { content, changed, large: changed && change.ratio > LARGE_CHANGE && change.words > LARGE_WORDS, follows: moved };
}

// ── An agent run from a script ────────────────────────────────────────────────────────────────────────────────────

/** The prompt scripts/follow.mjs gives a headless agent for one page: the rules, the difference, the page. */
export function adapterPrompt(brief) {
  const sources = brief.sources.map((s) => ({ ...s, files: s.files.map(({ path, status, patch, patch_cut, current, incomplete, note }) => ({ path, status, patch, patch_cut, current, ...(incomplete ? { incomplete } : {}), ...(note ? { note } : {}) })) }));
  return [
    `You are revising one page of a public wiki, "${brief.title}" (${brief.slug}), because files it was written from have changed.`,
    '',
    brief.instructions,
    '',
    'Reply in exactly this form and nothing else. First one line:',
    'SUMMARY: one or two plain sentences on what changed in the sources and what that did to the page.',
    'Then either the single line',
    'UNCHANGED',
    'or the whole revised body between these two marker lines:',
    '<<<BODY',
    'BODY>>>',
    '',
    'What changed in the sources (JSON: commits, and each followed file with its patch and its text as it is now):',
    JSON.stringify(sources, null, 2),
    '',
    'The page as it is now (frontmatter, then the body you are to return revised):',
    brief.source,
  ].join('\n');
}

/** Read an agent's reply to adapterPrompt: { summary, unchanged: true } or { summary, body }. */
export function parseAdapterReply(text) {
  const reply = lf(text);
  const summary = reply.match(/^SUMMARY:[ \t]*(.+)$/m)?.[1]?.trim() ?? '';
  if (summary.length < 10) throw new FollowError('the agent\'s reply has no SUMMARY line');
  const open = reply.indexOf('<<<BODY\n');
  const close = reply.lastIndexOf('\nBODY>>>');
  if (open !== -1 && close > open) return { summary, body: reply.slice(open + '<<<BODY\n'.length, close) };
  if (/^UNCHANGED[ \t]*$/m.test(reply)) return { summary, unchanged: true };
  throw new FollowError('the agent\'s reply is neither UNCHANGED nor a body between <<<BODY and BODY>>>');
}

/** Links for a reader: the file as it was at a commit, and everything that changed in the repository since. */
export const blobUrl = (repo, at, path) => `https://github.com/${repo}/blob/${at}/${path.split('/').map(encodeURIComponent).join('/')}`;
export const compareUrl = (repo, from, to = 'HEAD') => `https://github.com/${repo}/compare/${from}...${to}`;
