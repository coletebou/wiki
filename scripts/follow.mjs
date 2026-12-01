#!/usr/bin/env node
// Pages that follow sources (lib/follow.mjs), from a terminal or a scheduled job. The same operations the MCP server
// offers agents, so a person, an agent and a job all do one thing one way.
//
//   node scripts/follow.mjs status [slug...]            where every following page stands (--json for the data)
//   node scripts/follow.mjs status --report FILE        also write the state as Markdown (for a tracking issue)
//   node scripts/follow.mjs sync [--dry-run] [slug...]  rewrite excerpts that are behind, as pull requests
//   node scripts/follow.mjs brief <slug>                what an agent needs to revise one page (JSON)
//   node scripts/follow.mjs adapt [--dry-run] [--limit N] [slug...]
//                                                       revise each page whose prose is behind with a headless agent
//   node scripts/follow.mjs seed [--write]              make pages follow the files their `sources` already cite
//
// With --out DIR, sync and adapt also write each page as they propose it into DIR (most useful with --dry-run:
// `diff content/tmux.mdx DIR/tmux.mdx` shows what would change).
//
// The wiki is read from this checkout (or WIKI_DIR; `--site` reads the live site instead, which is what a job that
// has no fresh checkout should use). Reads of GitHub and pull requests use GITHUB_TOKEN, GH_TOKEN or WIKI_GITHUB_TOKEN,
// else `gh auth token`; status works without one. The agent `adapt` runs is WIKI_ADAPT_CMD: a shell command that
// takes the prompt on standard input and prints the reply (default: Claude Code, headless, with no tools).
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProcessor } from '@mdx-js/mdx';
import { FOLLOW_REPOS, FollowError, adapterPrompt, matchPaths, parseAdapterReply, pathProblem, setFollows } from '../lib/follow.mjs';
import { createReader } from '../lib/follow-reader.mjs';
import { parseFrontmatter } from '../lib/frontmatter.mjs';
import { loadDenyList, scanText } from '../lib/safety.mjs';
import { adaptationQueue, briefFor, openProposals, proposeAdaptation, sourceStatus, statusReport, syncSources } from '../mcp/follow-ops.mjs';
import { createGitHub, resolveToken } from '../mcp/github.mjs';
import { ProposalError, proposeEdit } from '../mcp/propose.mjs';
import { createSource } from '../mcp/wiki-source.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const command = args.shift();
const flag = (name, takesValue = false) => {
  const i = args.indexOf(name);
  if (i === -1) return takesValue ? null : false;
  const [, value] = args.splice(i, takesValue ? 2 : 1);
  return takesValue ? (value ?? null) : true;
};
const json = flag('--json');
const dryRun = flag('--dry-run');
const write = flag('--write');
const site = flag('--site');
const reportFile = flag('--report', true);
const outDir = flag('--out', true);
const limit = Number(flag('--limit', true) ?? 5);
const slugs = args.filter((a) => !a.startsWith('--'));

const SITE = (process.env.WIKI_SITE || 'https://wiki.coletebou.com').replace(/\/+$/, '');
const [owner, name] = (process.env.WIKI_REPO || 'coletebou/wiki').split('/');
const repo = { owner, name, branch: process.env.WIKI_BRANCH || 'master' };
const dir = site ? undefined : process.env.WIKI_DIR || ROOT;
const source = createSource({ dir, site: SITE, parse: parseFrontmatter });
const table = loadDenyList(path.join(ROOT, 'safety/denylist.json'));
const mdx = createProcessor({ format: 'mdx' });
const token = await resolveToken();
const github = createGitHub({ token });
const reader = createReader({ request: github.request });

/** proposeEdit bound to this wiki. A real proposal needs a token; a dry run validates against the checkout alone. */
async function proposer() {
  if (!dryRun && !token) throw new FollowError('no GitHub token: set GITHUB_TOKEN or GH_TOKEN, or log in with `gh auth login`');
  const live = dryRun ? null : github;
  return {
    propose: async (input) => {
      const out = await proposeEdit({ input: { ...input, dry_run: dryRun }, source, github: live, parse: parseFrontmatter, table, parseMdx: (b) => mdx.parse(b), repo });
      if (outDir) {
        mkdirSync(outDir, { recursive: true });
        for (const c of input.changes) writeFileSync(path.join(outDir, `${c.slug}.mdx`), c.content);
      }
      return out;
    },
    open: live ? await openProposals({ request: github.request, repo }) : new Map(),
  };
}

const short = (sha) => String(sha ?? '').slice(0, 7);
const MARK = { 'in-step': '=', behind: '<', held: '!', broken: 'x' };

function printStatus(status) {
  for (const p of status.pages) {
    console.log(`${MARK[p.state]} ${p.slug}: ${p.state}`);
    for (const f of p.follows) {
      const what = f.state === 'behind' ? `${f.changed.map((c) => c.path).join(', ')} changed, ${short(f.at)} to ${short(f.head)}` : f.state === 'broken' ? f.problem : `as of ${short(f.at)}`;
      console.log(`    follows ${f.repo}: ${f.state} (${what})`);
    }
    for (const e of p.excerpts) console.log(`    excerpt ${e.n} ${e.path} in ${e.repo}: ${e.state}${e.problem ? ` (${e.problem})` : ''}`);
  }
  const s = status.summary;
  console.log(`\n${s.following} following: ${s.in_step} in step, ${s.behind} behind, ${s.held} held, ${s.broken} broken`);
}

/** Run the agent: the prompt on standard input, the reply from standard output. The command comes from the operator. */
function runAgent(prompt) {
  const cmd = process.env.WIKI_ADAPT_CMD || 'claude -p --tools "" --strict-mcp-config --no-session-persistence';
  const cwd = mkdtempSync(path.join(tmpdir(), 'wiki-adapt-'));
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', cmd], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), 15 * 60_000);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      rmSync(cwd, { recursive: true, force: true });
      if (code === 0) resolve(out);
      else reject(new FollowError(`the agent command ended with ${code ?? 'a signal'}: ${err.trim().split('\n').pop() ?? ''}`));
    });
    child.stdin.end(prompt);
  });
}

const BLOB = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/blob\/[^/]+\/([^#?]+)/;

/** Make pages follow the files their `sources` already cite, in step as of the day each page was last emended. */
async function seed() {
  const { pages } = await source.load({ fresh: true });
  const plans = [];
  for (const page of pages) {
    const have = new Set((page.data.follows ?? []).map((f) => f.repo));
    const byRepo = new Map();
    for (const s of page.data.sources ?? []) {
      const m = String(s.url ?? '').match(BLOB);
      if (!m || !FOLLOW_REPOS.includes(m[1]) || have.has(m[1])) continue;
      const file = decodeURIComponent(m[2]);
      if (pathProblem(file)) continue;
      byRepo.set(m[1], [...new Set([...(byRepo.get(m[1]) ?? []), file])]);
    }
    if (!byRepo.size) continue;
    const day = page.data.updated instanceof Date ? page.data.updated.toISOString().slice(0, 10) : String(page.data.updated);
    const added = [];
    for (const [r, files] of byRepo) {
      const head = await reader.head(r);
      const at = (await reader.commitBefore(r, `${day}T23:59:59Z`)) ?? head;
      const [then, now] = await Promise.all([reader.tree(r, at), reader.tree(r, head)]);
      const paths = files.filter((f) => matchPaths([f], then).size || matchPaths([f], now).size).sort();
      const gone = files.filter((f) => !paths.includes(f));
      if (gone.length) console.error(`${page.slug}: ${gone.join(', ')} is not in ${r}; left out`);
      if (paths.length) added.push({ repo: r, paths, at });
    }
    if (added.length) plans.push({ page, follows: [...(page.data.follows ?? []).map(({ repo: r, paths, at }) => ({ repo: r, paths, at })), ...added], added });
  }
  for (const p of plans) {
    console.log(`${p.page.slug}: ${p.added.map((f) => `${f.repo} (${f.paths.length} file${f.paths.length === 1 ? '' : 's'}, as of ${short(f.at)})`).join('; ')}`);
    if (write) writeFileSync(path.join(dir ?? ROOT, 'content', p.page.file), setFollows(p.page.source, p.follows));
  }
  console.log(`\n${plans.length} page${plans.length === 1 ? '' : 's'} ${write ? 'now follow' : 'would follow'} the files they cite${write ? '' : ' (run with --write to record it)'}`);
}

async function adapt() {
  const status = await sourceStatus({ source, reader, only: slugs });
  const behind = status.pages.filter((p) => p.follows.some((f) => f.state === 'behind'));
  if (!behind.length) return console.log('no page\'s prose is behind its sources');
  const { propose, open } = await proposer();
  const { todo, waiting, left } = adaptationQueue({ behind, open, limit });
  for (const w of waiting) console.log(`${w.slug}: waiting on pull request #${w.pull_request}`);
  let failed = 0;
  for (const p of todo) {
    try {
      const brief = await briefFor({ input: { page: p.slug }, source, reader });
      const reply = parseAdapterReply(await runAgent(adapterPrompt(brief)));
      const out = await proposeAdaptation({
        input: { page: p.slug, base_sha: brief.sha, heads: brief.heads, summary: reply.summary, dry_run: dryRun, ...(reply.unchanged ? { unchanged: true } : { body: reply.body }) },
        source,
        reader,
        parseMdx: (b) => mdx.parse(b),
        propose,
        open,
      });
      const where = out.pull_request ?? `dry run, ${out.branch}`;
      console.log(`${p.slug}: ${out.changed ? 'revised' : 'still true, moved to the new commit'}${out.held_for_review ? ` (${out.unread?.length ? `not shown in full: ${out.unread.join('; ')}` : 'large'}: waits for review)` : ''}: ${where}\n    ${reply.summary}`);
    } catch (error) {
      failed++;
      console.log(`${p.slug}: not adapted: ${error.message}`);
      for (const d of error.details ?? []) console.log(`    - ${d}`);
    }
  }
  if (left) console.log(`\n${left} more behind; raise --limit to take them`);
  if (failed) process.exitCode = 1;
}

try {
  if (command === 'status') {
    const status = await sourceStatus({ source, reader, only: slugs });
    if (json) console.log(JSON.stringify(status, null, 2));
    else printStatus(status);
    const attention = status.summary.behind + status.summary.held + status.summary.broken;
    if (reportFile) {
      // The report is posted in public: it goes through the same lint as a page, and is withheld whole if it trips it.
      const report = statusReport(status);
      const hits = scanText(report, { table });
      writeFileSync(reportFile, hits.length ? 'The report was withheld: it did not pass the public-safety lint.\n' : report);
    }
    if (process.env.GITHUB_OUTPUT) writeFileSync(process.env.GITHUB_OUTPUT, `attention=${attention}\n`, { flag: 'a' });
  } else if (command === 'sync') {
    const out = await syncSources({ input: { pages: slugs, dry_run: dryRun }, source, reader, ...(await proposer()) });
    if (json) console.log(JSON.stringify(out, null, 2));
    else {
      for (const r of out.refreshed) console.log(`${r.slug}: rewrote ${r.excerpts.map((e) => `${e.path} (${short(e.at)})`).join(', ')}`);
      for (const p of out.proposals) console.log(`  ${p.pull_request ?? `dry run: ${p.title}`}`);
      for (const h of out.held) console.log(`${h.slug}: excerpt ${h.n} of ${h.path} is held: ${h.problem}`);
      for (const b of out.broken) console.log(`${b.slug}: ${b.path ?? b.repo} is broken: ${b.problem}`);
      for (const w of out.waiting) console.log(`${w.slug}: waiting on pull request #${w.pull_request}`);
      for (const r of out.refused) {
        console.log(`${r.slug}: not rewritten: ${r.problem}`);
        for (const d of r.details) console.log(`    - ${d}`);
      }
      if (out.refused.length) process.exitCode = 1;
      for (const p of out.prose_behind) console.log(`${p.slug}: prose is behind ${p.repos.join(', ')} (run adapt)`);
      if (!out.refreshed.length && !out.refused.length) console.log('no excerpt is behind its source');
    }
  } else if (command === 'brief') {
    if (slugs.length !== 1) throw new FollowError('brief takes one page');
    console.log(JSON.stringify(await briefFor({ input: { page: slugs[0] }, source, reader }), null, 2));
  } else if (command === 'adapt') {
    await adapt();
  } else if (command === 'seed') {
    await seed();
  } else {
    console.error(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 19).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
    process.exit(command ? 2 : 0);
  }
} catch (error) {
  if (error instanceof FollowError || error instanceof ProposalError) {
    console.error(`follow: ${error.message}`);
    for (const d of error.details ?? []) console.error(`  - ${d}`);
    process.exit(1);
  }
  throw error;
}
