// What can be done with the sources pages follow, for the MCP server and scripts/follow.mjs alike: say where each
// page stands, read a slice of a source, link a page to files, rewrite excerpts that are behind, hand an agent what
// it needs to revise a page's prose, take that revision, and settle an excerpt that is held.
//
// Nothing here writes to the wiki except through `propose` (mcp/propose.mjs proposeEdit, bound by the caller), so
// every change is validated and public-safety checked exactly as any other edit, and lands as a pull request.
import {
  FOLLOW_REPOS, FollowError, MAX_ANCHOR, adaptPage, blobUrl, digest, findExcerpts, langOf, matchPaths, newExcerpt, pathProblem, refreshExcerpts,
  resolveExcerpt, setFollows, sliceSource, validateFollows,
} from '../lib/follow.mjs';
import { adaptationBrief, followStatus } from '../lib/follow-reader.mjs';
import { ProposalError } from './propose.mjs';

const short = (sha) => String(sha ?? '').slice(0, 7);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** A status as a caller sees it: no page text, no source text, only where things stand and where to look. */
export const publicStatus = (s) => ({
  slug: s.slug,
  state: s.state,
  follows: s.follows.map(({ repo, paths, at, head, state, changed, compare, problem }) => ({ repo, paths, at, head, state, changed, compare, problem })),
  excerpts: s.excerpts.map(({ repo, path, from, to, at, head, state, problem, line, url }, i) => ({ n: i + 1, repo, path, from, to, at, head, state, problem, line, url })),
});

const find = (pages, name) => {
  const key = String(name).trim().toLowerCase();
  return (
    pages.find((p) => p.slug === key) ??
    pages.find((p) => String(p.data?.title ?? '').toLowerCase() === key) ??
    pages.find((p) => (p.data?.aliases ?? []).some((a) => String(a).toLowerCase() === key)) ??
    null
  );
};
const need = (pages, name) => {
  const page = find(pages, name);
  if (!page) throw new FollowError(`no page named "${name}"`);
  return page;
};

/** Where every page that follows something stands (or only the pages named). */
export async function sourceStatus({ source, reader, only }) {
  const { pages } = await source.load({ fresh: true });
  const slugs = only?.length ? only.map((n) => need(pages, n).slug) : undefined;
  const statuses = await followStatus({ pages, reader, only: slugs });
  const count = (state) => statuses.filter((s) => s.state === state).length;
  return {
    repos: FOLLOW_REPOS,
    summary: { following: statuses.length, in_step: count('in-step'), behind: count('behind'), held: count('held'), broken: count('broken') },
    pages: statuses.map(publicStatus),
  };
}

/** The state of the wiki's sources as Markdown, for a job summary or a tracking issue. Only public facts go in it. */
export function statusReport(status) {
  const { summary, pages } = status;
  const lines = [`${summary.following} folios follow a source: ${summary.in_step} in step, ${summary.behind} behind, ${summary.held} held, ${summary.broken} broken.`, ''];
  for (const state of ['broken', 'held', 'behind']) {
    const list = pages.filter((p) => p.state === state);
    if (!list.length) continue;
    lines.push(`### ${state[0].toUpperCase()}${state.slice(1)}`, '');
    for (const p of list) {
      lines.push(`- [${p.slug}](https://wiki.coletebou.com/${p.slug}/)`);
      for (const f of p.follows.filter((x) => x.state !== 'in-step')) {
        const what = f.state === 'behind' ? `${f.changed.map((c) => `\`${c.path}\`${c.status === 'modified' ? '' : ` (${c.status})`}`).join(', ')} changed ([what changed](${f.compare}))` : f.problem;
        lines.push(`  - follows ${f.repo}: ${what}`);
      }
      for (const e of p.excerpts.filter((x) => x.state !== 'in-step')) lines.push(`  - excerpt ${e.n} of \`${e.path}\` in ${e.repo}: ${e.state}${e.problem ? ` (${e.problem})` : ''}`);
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd() + '\n';
}

const anchorProblem = (name, v) => {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || /["\n\r]/.test(v)) return `${name} must be plain text from one line, without a double quote`;
  if (v.length > MAX_ANCHOR) return `${name} is ${v.length} characters, the most is ${MAX_ANCHOR}`;
  return null;
};

/** A slice of a file as it is now at the head of its repository, and the excerpt block that quotes it. */
export async function readSource({ reader, repo, path, from, to }) {
  const problem = pathProblem(path) ?? anchorProblem('from', from) ?? anchorProblem('to', to);
  if (problem) throw new FollowError(problem);
  const at = await reader.head(repo);
  const slice = sliceSource(await reader.file(repo, at, path), { from: from || undefined, to: to || undefined });
  return {
    repo,
    path,
    at,
    lines: [slice.start, slice.end],
    lang: langOf(path),
    hash: digest(slice.text),
    url: `${blobUrl(repo, at, path)}#L${slice.start}-L${slice.end}`,
    text: slice.text,
    excerpt: newExcerpt({ repo, path, from: from || undefined, to: to || undefined, at, text: slice.text }),
  };
}

/**
 * Make a page follow files of a repository (replacing what it followed of that repository), or stop following it.
 * The files are read first: every path must name a file at the commit the link is made at.
 */
export async function linkSource({ input, source, reader, propose }) {
  const { pages } = await source.load({ fresh: true });
  const page = need(pages, input.page);
  const current = Array.isArray(page.data?.follows) ? page.data.follows : [];
  let next;
  let summary;
  if (input.unfollow) {
    if (!current.some((f) => f.repo === input.repo)) throw new FollowError(`${page.slug} does not follow ${input.repo}`);
    next = current.filter((f) => f.repo !== input.repo);
    summary = `Stop following ${input.repo} from ${page.slug}.`;
  } else {
    const paths = [...new Set(input.paths ?? [])];
    const at = input.at ?? (await reader.head(input.repo));
    const entry = { repo: input.repo, paths, at };
    const problems = validateFollows([entry]);
    if (problems.length) throw new FollowError('that is not something a page can follow', problems);
    const tree = await reader.tree(input.repo, at);
    const empty = paths.filter((p) => !matchPaths([p], tree).size);
    if (empty.length) throw new FollowError(`${empty.join(', ')} names no file in ${input.repo} at ${short(at)}`);
    next = current.some((f) => f.repo === input.repo) ? current.map((f) => (f.repo === input.repo ? entry : f)) : [...current, entry];
    summary = `Make ${page.slug} follow ${paths.join(', ')} in ${input.repo}, in step as of ${short(at)}.`;
  }
  const content = setFollows(page.source, next.map(({ repo, paths, at }) => ({ repo, paths, at })));
  return propose({ title: `docs(${page.slug}): ${input.unfollow ? 'stop following' : 'follow'} ${input.repo.split('/')[1]}`, summary, dry_run: input.dry_run, changes: [{ slug: page.slug, content, base_sha: page.sha }] });
}

/** Pages an open proposal already changes: path -> pull request number. Nothing is proposed twice for one page. */
export async function openProposals({ request, repo }) {
  const out = new Map();
  if (!request) return out;
  const pulls = await request('GET', `/repos/${repo.owner}/${repo.name}/pulls?state=open&per_page=100`);
  for (const pr of pulls.filter((p) => String(p.head?.ref ?? '').startsWith('agent-edit/'))) {
    const files = await request('GET', `/repos/${repo.owner}/${repo.name}/pulls/${pr.number}/files?per_page=100`);
    for (const f of files) if (!out.has(f.filename)) out.set(f.filename, pr.number);
  }
  return out;
}

const waitingOn = (open, slug) => open.get(`content/${slug}.mdx`) ?? null;

/**
 * Rewrite every excerpt that is behind from its source, as pull requests of at most ten pages each. Held and broken
 * excerpts are reported and left alone, and so is a page whose new text the wiki's checks refuse. Pages whose prose is behind are named: they need an agent (adaptation_brief).
 */
export async function syncSources({ input = {}, source, reader, propose, open = new Map(), now = new Date() }) {
  const { pages } = await source.load({ fresh: true });
  const slugs = input.pages?.length ? input.pages.map((n) => need(pages, n).slug) : undefined;
  const statuses = await followStatus({ pages, reader, only: slugs });
  const bySlug = new Map(pages.map((p) => [p.slug, p]));
  const out = { refreshed: [], held: [], broken: [], waiting: [], refused: [], prose_behind: [], proposals: [] };
  const changes = [];
  for (const s of statuses) {
    for (const [i, e] of s.excerpts.entries()) {
      if (e.state === 'held' || e.state === 'broken') out[e.state].push({ slug: s.slug, n: i + 1, repo: e.repo, path: e.path, problem: e.problem });
    }
    for (const f of s.follows) {
      if (f.state === 'broken') out.broken.push({ slug: s.slug, repo: f.repo, problem: f.problem });
    }
    if (s.follows.some((f) => f.state === 'behind')) out.prose_behind.push({ slug: s.slug, repos: s.follows.filter((f) => f.state === 'behind').map((f) => f.repo) });
    const page = bySlug.get(s.slug);
    const plan = refreshExcerpts(page, s.excerpts, now);
    if (!plan) continue;
    const pr = waitingOn(open, s.slug);
    if (pr) {
      out.waiting.push({ slug: s.slug, pull_request: pr });
      continue;
    }
    const done = s.excerpts.filter((e) => e.state === 'behind').map((e) => ({ repo: e.repo, path: e.path, at: e.head }));
    changes.push({ slug: s.slug, content: plan.content, base_sha: page.sha, done });
  }
  const send = (batch) => {
    const count = batch.reduce((n, c) => n + c.done.length, 0);
    const lines = batch.flatMap((c) => c.done.map((d) => `- ${c.slug}: ${d.path} in ${d.repo}, as of ${short(d.at)}`));
    return propose({
      title: `docs(${batch.length === 1 ? batch[0].slug : 'content'}): bring ${plural(count, 'excerpt')} in step with ${count === 1 ? 'its source' : 'their sources'}`,
      summary: [`${plural(count, 'excerpt')} rewritten from ${count === 1 ? 'its source' : 'their sources'}, word for word, because the source changed.`, '', ...lines].join('\n'),
      dry_run: input.dry_run,
      changes: batch.map(({ slug, content, base_sha }) => ({ slug, content, base_sha })),
    });
  };
  const sent = (batch, proposal) => {
    out.proposals.push(proposal);
    for (const c of batch) out.refreshed.push({ slug: c.slug, excerpts: c.done });
  };
  for (let i = 0; i < changes.length; i += 10) {
    const batch = changes.slice(i, i + 10);
    try {
      sent(batch, await send(batch));
    } catch (error) {
      if (!(error instanceof ProposalError)) throw error;
      // One page's new text does not pass the wiki's checks (a source line the public-safety lint refuses, say).
      // It must not hold the others back: each page is proposed by itself, and the one that fails is reported.
      for (const c of batch) {
        try {
          sent([c], await send([c]));
        } catch (one) {
          if (!(one instanceof ProposalError)) throw one;
          out.refused.push({ slug: c.slug, problem: one.message, details: one.details ?? [] });
        }
      }
    }
  }
  return out;
}

/**
 * Which pages a run of adaptations takes: the first `limit` that are free. A page whose pull request is still open is
 * set aside before the limit is applied, so one unmerged proposal never stalls a run of one page at a time.
 */
export function adaptationQueue({ behind, open = new Map(), limit }) {
  const pr = (p) => open.get(`content/${p.slug}.mdx`);
  const free = behind.filter((p) => pr(p) === undefined);
  const todo = free.slice(0, limit);
  return {
    todo,
    waiting: behind.filter((p) => pr(p) !== undefined).map((p) => ({ slug: p.slug, pull_request: pr(p) })),
    left: free.length - todo.length,
  };
}

/** What an agent needs to revise one page's prose from the files it follows, or why there is nothing to revise. */
export async function briefFor({ input, source, reader }) {
  const { pages } = await source.load({ fresh: true });
  const page = need(pages, input.page);
  const [status] = await followStatus({ pages, reader, only: [page.slug] });
  if (!status?.follows.length) throw new FollowError(`${page.slug} follows nothing; link it to its sources first (link_source)`);
  const brief = await adaptationBrief({ page, status, reader });
  if (!brief) return { slug: page.slug, state: status.state, nothing_to_do: true, follows: publicStatus(status).follows };
  return brief;
}

/**
 * Take an agent's revision of a page whose sources changed (or its word that nothing needed changing), move each `at`
 * to the commit it was revised against, and propose it. A revision that rewrites most of the page waits for review.
 */
export async function proposeAdaptation({ input, source, reader, propose, parseMdx, open = new Map(), now = new Date() }) {
  const { pages } = await source.load({ fresh: true });
  const page = need(pages, input.page);
  if ((input.body === undefined) === !input.unchanged) throw new FollowError('give either "body" (the revised page body) or "unchanged": true, not both or neither');
  if (input.base_sha && page.sha && input.base_sha !== page.sha) throw new FollowError(`${page.slug} changed since the brief was made (${short(input.base_sha)} then, ${short(page.sha)} now); ask for the brief again`);
  const pr = waitingOn(open, page.slug);
  if (pr) throw new FollowError(`pull request #${pr} already changes ${page.slug}; wait for it to land or close it`);
  const [status] = await followStatus({ pages, reader, only: [page.slug] });
  const behind = (status?.follows ?? []).filter((f) => f.state === 'behind');
  if (!behind.length) throw new FollowError(`${page.slug} is in step with everything it follows; there is nothing to adapt`);
  // The page is brought in step with the commits the agent read (the brief's `heads`), which must still be the head:
  // a change that arrived since was not read, and is not marked as if it had been.
  const given = input.heads && typeof input.heads === 'object' ? input.heads : {};
  for (const f of behind) {
    if (typeof given[f.repo] !== 'string') throw new FollowError(`"heads" must give the commit of ${f.repo} the brief was made at (the brief's "heads")`);
    if (given[f.repo] !== f.head) throw new FollowError(`${f.repo} moved again since the brief (${short(given[f.repo])} then, ${short(f.head)} now); ask for the brief again`);
  }
  const heads = new Map(behind.map((f) => [f.repo, f.head]));
  const adapted = adaptPage(page, { body: input.unchanged ? undefined : input.body, heads, now, parseMdx });
  const names = behind.map((f) => `${f.repo.split('/')[1]}@${short(f.head)}`).join(', ');
  const why = String(input.summary ?? '').trim();
  if (why.length < 10) throw new FollowError('"summary" must say what in the sources changed and what that did to the page (it becomes the pull request description)');
  // A changed file the brief could not show in full was not read, whatever the agent concluded: the proposal says
  // so and waits for a person instead of marking the page as in step with it.
  const brief = await adaptationBrief({ page, status, reader });
  const unread = (brief?.sources ?? []).flatMap((s) => s.files.filter((f) => f.incomplete).map((f) => `${s.repo}: ${f.path}`));
  const result = await propose({
    title: `docs(${page.slug}): ${adapted.changed ? 'bring in step with' : 'still true as of'} ${names}`,
    summary: [
      why,
      '',
      ...behind.map((f) => `- ${f.repo}: ${short(f.at)} to ${short(f.head)} (${f.changed.map((c) => c.path).join(', ')})`),
      ...(unread.length ? ['', `Not shown to the agent in full, so check the page against it before merging: ${unread.join('; ')}`] : []),
    ].join('\n'),
    dry_run: input.dry_run,
    review: adapted.large || unread.length > 0,
    changes: [{ slug: page.slug, content: adapted.content, base_sha: page.sha }],
  });
  return { ...result, changed: adapted.changed, held_for_review: adapted.large || unread.length > 0, unread };
}

/** Settle an excerpt that is held (or broken): take the source's text, keep the page's, or unlink it. */
export async function resolveSource({ input, source, reader, propose, now = new Date() }) {
  const { pages } = await source.load({ fresh: true });
  const page = need(pages, input.page);
  const [status] = await followStatus({ pages, reader, only: [page.slug] });
  const state = status?.excerpts[(input.excerpt ?? 1) - 1];
  if (!state) throw new FollowError(`${page.slug} has ${plural(findExcerpts(page.body).length, 'excerpt')}; "excerpt" counts them from 1`);
  if (state.excerpt.problem) throw new FollowError(`that excerpt is malformed (${state.excerpt.problem}); fix it with an ordinary edit`);
  if (state.state === 'in-step' && input.take !== 'unlink') throw new FollowError('that excerpt is in step with its source; there is nothing to settle');
  const content = resolveExcerpt(page, state, input.take, now);
  const what = { source: 'take the source\'s text', page: 'keep the page\'s text', unlink: 'stop following its source' }[input.take];
  return propose({
    title: `docs(${page.slug}): ${what} for an excerpt of ${state.path.split('/').pop()}`,
    summary: `Excerpt ${input.excerpt ?? 1} of ${page.slug} (${state.path} in ${state.repo}) was ${state.state}: ${what}.`,
    dry_run: input.dry_run,
    changes: [{ slug: page.slug, content, base_sha: page.sha }],
  });
}
