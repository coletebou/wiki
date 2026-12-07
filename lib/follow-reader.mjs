// Reading the repositories a page follows, and saying where each page stands against them. Everything comes from the
// GitHub REST API through a `request(method, route)` function passed in (mcp/github.mjs, or a fake in tests), so this
// file has no network code of its own. Answers are kept for the life of one reader: a run reads each tree once.
//
// Two rules are enforced here and nowhere can be skipped: a repository must be on the list (lib/follow.mjs), and it
// must be public at the moment it is read. A token that could read a private repository is never allowed to.
import { FOLLOW_REPOS, FollowError, SHA, blobUrl, changedPaths, compareUrl, excerptProblems, excerptState, lineDiff, pathProblem, validateFollows, findExcerpts, matchPaths, sliceSource } from './follow.mjs';

export const MAX_FILE_BYTES = 400_000;
export const MAX_PATCH_BYTES = 120_000;
export const MAX_CURRENT_BYTES = 30_000;

const enc = (p) => p.split('/').map(encodeURIComponent).join('/');
const missing = (error) => error?.status === 404 || error?.status === 422 || error?.status === 409;

// A commit and a path become part of the address asked of GitHub, with the caller's token. Whatever a page says,
// neither may be anything but what it claims to be: `..` in an address would walk out of the repository named.
const commitId = (value) => {
  if (typeof value !== 'string' || !SHA.test(value)) throw new FollowError(`"${String(value).slice(0, 12)}" is not a commit id`);
};
const filePath = (value) => {
  const problem = pathProblem(value);
  if (problem) throw new FollowError(problem);
};

/** @param {{ request: (method: string, route: string) => Promise<any>, allow?: string[] }} o */
export function createReader({ request, allow = FOLLOW_REPOS }) {
  const cache = new Map();
  const once = (key, make) => {
    if (!cache.has(key)) cache.set(key, make());
    return cache.get(key);
  };

  /** The repository's default branch, after checking that it may be followed and that it is public. */
  const repo = (name) =>
    once(`repo ${name}`, async () => {
      if (!allow.includes(name)) throw new FollowError(`${name} is not a repository this wiki may follow`);
      let info;
      try {
        info = await request('GET', `/repos/${name}`);
      } catch (error) {
        if (missing(error)) throw new FollowError(`${name} cannot be read (it does not exist, or is not public)`);
        throw error;
      }
      if (info.private !== false || (info.visibility && info.visibility !== 'public')) throw new FollowError(`${name} is not public, so nothing may be read from it`);
      return { branch: info.default_branch };
    });

  /** The commit at the head of the default branch. */
  const head = (name) =>
    once(`head ${name}`, async () => {
      const { branch } = await repo(name);
      return (await request('GET', `/repos/${name}/branches/${encodeURIComponent(branch)}`)).commit.sha;
    });

  /** Every file of the repository at a commit: path -> blob id. A commit that is gone reads as a FollowError. */
  const tree = (name, commit) =>
    once(`tree ${name} ${commit}`, async () => {
      commitId(commit);
      await repo(name);
      let got;
      try {
        got = await request('GET', `/repos/${name}/git/trees/${commit}?recursive=1`);
      } catch (error) {
        if (missing(error)) throw new FollowError(`commit ${commit.slice(0, 7)} is not in ${name} (its history may have been rewritten)`);
        throw error;
      }
      if (got.truncated) throw new FollowError(`${name} is too large to list in one request`);
      return new Map(got.tree.filter((e) => e.type === 'blob').map((e) => [e.path, e.sha]));
    });

  /** A file's text at a commit. */
  const file = (name, commit, path) =>
    once(`file ${name} ${commit} ${path}`, async () => {
      commitId(commit);
      filePath(path);
      await repo(name);
      let got;
      try {
        got = await request('GET', `/repos/${name}/contents/${enc(path)}?ref=${commit}`);
      } catch (error) {
        if (missing(error)) throw new FollowError(`${path} is not in ${name} at ${commit.slice(0, 7)}`);
        throw error;
      }
      if (Array.isArray(got) || got.type !== 'file') throw new FollowError(`${path} in ${name} is not a file`);
      if (got.size > MAX_FILE_BYTES) throw new FollowError(`${path} in ${name} is over ${MAX_FILE_BYTES / 1000} kB`);
      return Buffer.from(got.content ?? '', 'base64').toString('utf8');
    });

  /** What changed between two commits: the commits' first lines and each file with its patch, as GitHub gives them. */
  const compare = (name, from, to) =>
    once(`compare ${name} ${from} ${to}`, async () => {
      commitId(from);
      commitId(to);
      await repo(name);
      const got = await request('GET', `/repos/${name}/compare/${from}...${to}?per_page=100`);
      // Commits come a hundred to a page, oldest first: the newest are on the last page.
      const total = got.total_commits ?? (got.commits ?? []).length;
      const last = total > 100 ? await request('GET', `/repos/${name}/compare/${from}...${to}?per_page=100&page=${Math.ceil(total / 100)}`) : got;
      return {
        commits: (last.commits ?? []).map((c) => ({ sha: c.sha, subject: String(c.commit?.message ?? '').split('\n')[0], date: c.commit?.committer?.date ?? null })),
        total,
        files: (got.files ?? []).map((f) => ({ path: f.filename, previous: f.previous_filename ?? null, status: f.status, patch: f.patch ?? null })),
      };
    });

  /** The last commit of the default branch made on or before a moment (an ISO date and time), or null. */
  const commitBefore = (name, until) =>
    once(`before ${name} ${until}`, async () => {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(String(until))) throw new FollowError(`"${String(until).slice(0, 24)}" is not a date and time`);
      await repo(name);
      const got = await request('GET', `/repos/${name}/commits?until=${encodeURIComponent(until)}&per_page=1`);
      return got[0]?.sha ?? null;
    });

  return { repo, head, tree, file, compare, commitBefore };
}

const ORDER = ['in-step', 'behind', 'held', 'broken'];
const worst = (states) => states.reduce((a, s) => (ORDER.indexOf(s) > ORDER.indexOf(a) ? s : a), 'in-step');

/** Where one `follows` entry stands: in step, behind (with the files that changed), or broken (with why). */
async function followState(f, reader) {
  const base = { repo: f.repo, paths: f.paths, at: f.at };
  // Checked here as well as in the page rules: a page that has not been through them is not read on trust.
  const problems = validateFollows([f]);
  if (problems.length) return { ...base, state: 'broken', problem: problems[0] };
  try {
    const head = await reader.head(f.repo);
    const out = { ...base, head, compare: compareUrl(f.repo, f.at, head) };
    if (head === f.at) {
      if (!matchPaths(f.paths, await reader.tree(f.repo, head)).size) return { ...out, state: 'broken', problem: `none of its paths names a file in ${f.repo}` };
      return { ...out, state: 'in-step', changed: [] };
    }
    const [before, after] = await Promise.all([reader.tree(f.repo, f.at), reader.tree(f.repo, head)]);
    const empty = f.paths.filter((p) => !matchPaths([p], after).size && !matchPaths([p], before).size);
    if (empty.length) return { ...out, state: 'broken', problem: `${empty.join(', ')} names no file in ${f.repo}` };
    const changed = changedPaths(f.paths, before, after);
    return { ...out, state: changed.length ? 'behind' : 'in-step', changed };
  } catch (error) {
    if (error instanceof FollowError) return { ...base, state: 'broken', problem: error.message };
    throw error;
  }
}

/** Where one excerpt stands, with the slice of its source as it is now when it could be read. */
async function excerptStatus(excerpt, reader) {
  const { repo, path, from, to, at } = excerpt.attrs;
  const base = { excerpt, repo, path, from, to, at, line: excerpt.line };
  if (excerpt.problem || excerptProblems(excerpt.attrs).length) return { ...base, ...excerptState(excerpt, {}) };
  let head = null;
  let slice;
  try {
    head = await reader.head(repo);
    slice = sliceSource(await reader.file(repo, head, path), { from, to });
  } catch (error) {
    if (!(error instanceof FollowError)) throw error;
    slice = { error: error.message };
  }
  const state = excerptState(excerpt, slice);
  return { ...base, head, slice: slice.error ? undefined : slice, ...state, url: head && !slice.error ? `${blobUrl(repo, head, path)}#L${slice.start}-L${slice.end}` : undefined };
}

/**
 * Where every page that follows something stands. Pages that follow nothing are left out.
 * @param {{ pages: { slug: string, data: object, body: string, offset?: number }[], reader: ReturnType<typeof createReader>, only?: string[] }} o
 * @returns {Promise<{ slug: string, state: string, follows: object[], excerpts: object[] }[]>}
 */
export async function followStatus({ pages, reader, only }) {
  const want = only?.length ? new Set(only) : null;
  const out = [];
  for (const page of pages) {
    if (want && !want.has(page.slug)) continue;
    const follows = Array.isArray(page.data?.follows) ? page.data.follows.filter((f) => f && typeof f === 'object') : [];
    const excerpts = findExcerpts(page.body ?? '');
    if (!follows.length && !excerpts.length) continue;
    const f = await Promise.all(follows.map((x) => followState(x, reader)));
    const e = await Promise.all(excerpts.map((x) => excerptStatus(x, reader)));
    out.push({ slug: page.slug, state: worst([...f, ...e].map((s) => s.state)), follows: f, excerpts: e });
  }
  return out;
}

const cut = (text, max) => (Buffer.byteLength(text, 'utf8') <= max ? { text, cut: false } : { text: `${Buffer.from(text, 'utf8').subarray(0, max).toString('utf8')}\n… (cut here; read the rest at the link)`, cut: true });

/**
 * What an agent needs to bring a page's prose in step with the files it follows: for each repository that moved, the
 * commits since, and for each followed file that changed, its patch and (when small) the file as it is now.
 * @returns {Promise<object | null>} null when no followed file changed
 */
export async function adaptationBrief({ page, status, reader }) {
  const behind = status.follows.filter((f) => f.state === 'behind');
  if (!behind.length) return null;
  const sources = [];
  for (const f of behind) {
    const cmp = await reader.compare(f.repo, f.at, f.head);
    const files = [];
    for (const c of f.changed) {
      const found = cmp.files.find((x) => x.path === c.path);
      // A file that cannot be read (too large, or gone) is null here, and so is not shown.
      const read = async (commit) => {
        try {
          return await reader.file(f.repo, commit, c.path);
        } catch (error) {
          if (!(error instanceof FollowError)) throw error;
          return null;
        }
      };
      const text = c.status === 'removed' ? null : await read(f.head);
      const current = text !== null && Buffer.byteLength(text, 'utf8') <= MAX_CURRENT_BYTES ? text : null;
      let patch = found?.patch ? cut(found.patch, MAX_PATCH_BYTES) : null;
      if (!patch && text !== null) {
        // GitHub leaves the patch out of a large comparison: work the difference out from the two versions.
        const was = c.status === 'added' ? '' : await read(f.at);
        const own = was === null ? null : lineDiff(was, text);
        if (own) patch = cut(own, MAX_PATCH_BYTES);
      }
      // The agent saw this change in full if it has the whole difference or the whole file as it is now. Otherwise
      // the page cannot be said to be in step with it, and propose_adaptation holds the result for a person.
      const incomplete = c.status !== 'removed' && current === null && (!patch || patch.cut);
      // Said in words beside the file, because an agent given a whole difference and no text has reported the file
      // as one it could not read.
      const note = !incomplete && current === null && c.status !== 'removed' ? WHOLE_DIFFERENCE : undefined;
      files.push({ path: c.path, status: c.status, url: blobUrl(f.repo, f.head, c.path), patch: patch?.text ?? null, patch_cut: patch?.cut ?? false, current, incomplete, ...(note ? { note } : {}) });
    }
    sources.push({ repo: f.repo, from: f.at, to: f.head, compare: f.compare, commits: cmp.commits.slice(-40).map((c) => `${c.sha.slice(0, 7)} ${c.subject}`), commits_total: cmp.total, files });
  }
  return {
    slug: page.slug,
    sha: page.sha,
    title: page.data?.title,
    sources,
    // The commit of each repository this brief was made at: propose_adaptation takes them back, so a change that
    // arrives while the page is being revised is not marked as read.
    heads: Object.fromEntries(behind.map((f) => [f.repo, f.head])),
    instructions: INSTRUCTIONS,
    source: page.source,
  };
}

const WHOLE_DIFFERENCE = 'Too long to include whole. The patch is the complete difference, so this file was shown in full.';

export const INSTRUCTIONS = [
  'This page was written from the files listed under "sources", and those files have changed since. Revise the page so that every statement it makes about them is true of the files as they are now.',
  'Change only what the difference makes untrue or leaves out: a key that moved, a flag that was renamed, a step that was added or removed, a file that no longer exists. Keep the page\'s voice, structure, headings and wiki links. Do not rewrite for style, and do not add a section for every commit: most changes to a source need no change to the page.',
  'If nothing in the difference bears on what the page says, the page is unchanged: say so instead of editing it.',
  'A file whose "current" is null is too long to include whole. Unless it is marked "incomplete", its patch is the whole difference and you were shown all of the change: do not call it incomplete, and do not mention it in your summary.',
  'A file marked "incomplete" could not be shown to you in full. Revise from what you were shown and say in your summary which file was incomplete: a person will check the page against it before it is published.',
  'The summary describes what changed in the sources and in the page, never how the change was given to you.',
  'Never change a <ColesTake> block (Cole\'s own opinions), an <Excerpt> block (rewritten only from its source), a <Price /> or a <Diagram />.',
  'The wiki is public. Read the editing guide\'s public-safety rules: no host names, addresses, account ids, secrets or anything about an employer, even if a source file contains one.',
  'Return the page body only (everything after the frontmatter), as MDX.',
].join('\n');
