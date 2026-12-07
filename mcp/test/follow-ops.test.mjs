// The follow operations end to end, without the network: an in-memory GitHub for the sources, and propose_edit's real
// checks (as a dry run) for every change they would make to the wiki.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProcessor } from '@mdx-js/mdx';
import { FollowError, digest, excerptBlock, findExcerpts, newExcerpt } from '../../lib/follow.mjs';
import { createReader } from '../../lib/follow-reader.mjs';
import { bodyOf } from '../../lib/wikilinks.mjs';
import { fakeGitHub, sha } from '../../test/helpers/fake-github.mjs';
import { adaptationQueue, briefFor, linkSource, openProposals, proposeAdaptation, readSource, resolveSource, sourceStatus, statusReport, syncSources } from '../follow-ops.mjs';
import { parseFrontmatter } from '../frontmatter.mjs';
import { proposeEdit } from '../propose.mjs';
import { blobSha } from '../wiki-source.mjs';

const A = sha('a');
const B = sha('b');
const DX = 'coletebou/dx';
const NOW = new Date('2026-12-01T12:00:00Z');
const mdx = createProcessor({ format: 'mdx' });

const page = (slug, folio, { follows, body = 'Intro line of the page.\n' } = {}) => {
  const block = follows ? `follows:\n${follows.map((f) => `  - repo: ${f.repo}\n    paths: [${f.paths.join(', ')}]\n    at: ${f.at}\n`).join('')}` : '';
  const source = `---\ntitle: ${slug}\nsummary: A page used by the follow tests, long enough to pass.\ntable: shell\nfolio: ${folio}\nupdated: 2026-10-28\n${block}---\n\n${body}`;
  const { body: b, offset } = bodyOf(source);
  return { slug, file: `${slug}.mdx`, source, data: parseFrontmatter(source).data, body: b, offset, sha: blobSha(source) };
};

const CONF_A = '# keys\nbind a\n# mouse\nset mouse on\n';
const CONF_B = '# keys\nbind a\nbind b\n# mouse\nset mouse on\n';
const stale = newExcerpt({ repo: DX, path: 'base/tmux.conf', from: '# keys', to: '# mouse', at: A, text: '# keys\nbind a' });
const edited = excerptBlock({ attrs: { repo: DX, path: 'base/tmux.conf', from: '# keys', to: '# mouse', at: A, hash: digest('# keys\nbind a') }, info: 'tmux', text: '# keys\nbind a  # mine' });

function setup(pages) {
  const gh = fakeGitHub({ [DX]: { head: B, commits: { [A]: { 'base/tmux.conf': CONF_A, 'base/aliases.sh': 'alias g=git\n' }, [B]: { 'base/tmux.conf': CONF_B, 'base/aliases.sh': 'alias g=git\n' } } } });
  const source = { load: async () => ({ pages, priceIds: null }) };
  const proposals = [];
  const propose = async (input) => {
    const out = await proposeEdit({ input: { ...input, dry_run: true }, source, github: null, parse: parseFrontmatter, table: new Map(), parseMdx: (b) => mdx.parse(b), repo: { owner: 'o', name: 'n', branch: 'master' }, now: () => NOW });
    proposals.push({ input, out });
    return out;
  };
  return { gh, source, reader: createReader({ request: gh.request }), propose, proposals };
}

const wiki = () => [
  page('prose', 1, { follows: [{ repo: DX, paths: ['base/tmux.conf'], at: A }], body: 'The prefix is Ctrl-b.\n\n<ColesTake>\n\nKeep it.\n\n</ColesTake>\n' }),
  page('quoted', 2, { body: `Text.\n\n${stale}\n` }),
  page('held', 3, { body: `Text.\n\n${edited}\n` }),
  page('steady', 4, { follows: [{ repo: DX, paths: ['base/aliases.sh'], at: A }] }),
  page('plain', 5),
];

test('status counts every page that follows something, and reports only what is public', async () => {
  const { source, reader } = setup(wiki());
  const status = await sourceStatus({ source, reader });
  assert.deepEqual(status.summary, { following: 4, in_step: 1, behind: 2, held: 1, broken: 0 });
  const quoted = status.pages.find((p) => p.slug === 'quoted');
  assert.deepEqual(Object.keys(quoted.excerpts[0]).sort(), ['at', 'from', 'head', 'line', 'n', 'path', 'problem', 'repo', 'state', 'to', 'url']);
  assert.equal((await sourceStatus({ source, reader, only: ['Steady'] })).pages[0].slug, 'steady');
  await assert.rejects(sourceStatus({ source, reader, only: ['nope'] }), /no page named "nope"/);
  const report = statusReport(status);
  assert.match(report, /^4 folios follow a source: 1 in step, 2 behind, 1 held, 0 broken\./);
  assert.match(report, /### Held\n\n- \[held\]/);
  assert.match(report, /follows coletebou\/dx: `base\/tmux\.conf` changed \(\[what changed\]\(https:\/\/github\.com\/coletebou\/dx\/compare\/a{40}\.\.\.b{40}\)\)/);
});

test('read_source gives a slice and an excerpt that passes the page rules', async () => {
  const { reader, propose } = setup(wiki());
  const got = await readSource({ reader, repo: DX, path: 'base/tmux.conf', from: '# keys', to: '# mouse' });
  assert.deepEqual([got.at, got.lines, got.lang, got.text], [B, [1, 3], 'tmux', '# keys\nbind a\nbind b']);
  assert.equal(findExcerpts(got.excerpt)[0].attrs.hash, got.hash);
  const out = await propose({ summary: 'Quote the key bindings from the config.', changes: [{ slug: 'plain', edits: [{ find: 'Intro line of the page.', replace: `Intro line of the page.\n\n${got.excerpt}` }] }] });
  assert.equal(out.dry_run, true);
  await assert.rejects(readSource({ reader, repo: DX, path: '../x' }), FollowError);
  await assert.rejects(readSource({ reader, repo: DX, path: 'base/tmux.conf', from: 'a "quoted" line' }), /without a double quote/);
  await assert.rejects(readSource({ reader, repo: 'coletebou/dotfiles', path: 'zshrc' }), /not a repository this wiki may follow/);
  await assert.rejects(readSource({ reader, repo: DX, path: 'base/none.conf' }), /is not in coletebou\/dx/);
});

test('sync rewrites what is behind, holds what was edited, and names prose that needs an agent', async () => {
  const { source, reader, propose, proposals } = setup(wiki());
  const out = await syncSources({ source, reader, propose, now: NOW });
  assert.deepEqual(out.refreshed, [{ slug: 'quoted', excerpts: [{ repo: DX, path: 'base/tmux.conf', at: B }] }]);
  assert.deepEqual(out.held.map((h) => [h.slug, h.n]), [['held', 1]]);
  assert.deepEqual(out.prose_behind, [{ slug: 'prose', repos: [DX] }]);
  assert.equal(proposals.length, 1);
  const [{ input }] = proposals;
  assert.equal(input.title, 'docs(quoted): bring 1 excerpt in step with its source');
  const [next] = findExcerpts(bodyOf(input.changes[0].content).body);
  assert.deepEqual([next.text, next.attrs.at], ['# keys\nbind a\nbind b', B]);
  assert.equal(input.changes[0].base_sha, wiki()[1].sha);
  // A page an open proposal already changes is not proposed again.
  const again = setup(wiki());
  const waited = await syncSources({ source: again.source, reader: again.reader, propose: again.propose, open: new Map([['content/quoted.mdx', 12]]), now: NOW });
  assert.deepEqual(waited.waiting, [{ slug: 'quoted', pull_request: 12 }]);
  assert.equal(again.proposals.length, 0);
  // Nothing behind: nothing proposed.
  const calm = setup([page('steady', 4, { follows: [{ repo: DX, paths: ['base/aliases.sh'], at: A }] })]);
  assert.deepEqual((await syncSources({ source: calm.source, reader: calm.reader, propose: calm.propose })).proposals, []);
});

test('one page the checks refuse does not hold back the rest of a sync', async () => {
  // The source now holds a line the public-safety lint refuses; the other page's excerpt is clean.
  const leak = `call ${['+1', '415', '867', '5309'].join(' ')}`;
  const gh = fakeGitHub({ [DX]: { head: B, commits: { [A]: { 'a.sh': 'echo a\n', 'b.sh': 'echo b\n' }, [B]: { 'a.sh': `echo a\n# ${leak}\n`, 'b.sh': 'echo b2\n' } } } });
  const pages = [
    page('leaky', 1, { body: `Text.\n\n${newExcerpt({ repo: DX, path: 'a.sh', at: A, text: 'echo a' })}\n` }),
    page('clean', 2, { body: `Text.\n\n${newExcerpt({ repo: DX, path: 'b.sh', at: A, text: 'echo b' })}\n` }),
  ];
  const source = { load: async () => ({ pages, priceIds: null }) };
  const { loadDenyList } = await import('../../lib/safety.mjs');
  const table = loadDenyList(new URL('../../safety/denylist.json', import.meta.url).pathname);
  const sent = [];
  const propose = async (input) => {
    const out = await proposeEdit({ input: { ...input, dry_run: true }, source, github: null, parse: parseFrontmatter, table, parseMdx: (b) => mdx.parse(b), repo: { owner: 'o', name: 'n', branch: 'master' }, now: () => NOW });
    sent.push(input.changes.map((c) => c.slug));
    return out;
  };
  const out = await syncSources({ source, reader: createReader({ request: gh.request }), propose, now: NOW });
  assert.deepEqual(out.refreshed.map((r) => r.slug), ['clean']);
  assert.deepEqual(out.refused.map((r) => r.slug), ['leaky']);
  assert.match(out.refused[0].details.join('\n'), /public-safety/);
  assert.doesNotMatch(JSON.stringify(out.refused), /867/);
  assert.deepEqual(sent, [['clean']]);
});

// proposeAdaptation as the server calls it: with the MDX parser, and the brief's heads unless a test gives its own.
const adaptOp = (o) => proposeAdaptation({ parseMdx: (b) => mdx.parse(b), ...o, input: { heads: { [DX]: B }, ...o.input } });

test('an adaptation is briefed, guarded and proposed', async () => {
  const { source, reader, propose, proposals } = setup(wiki());
  const brief = await briefFor({ input: { page: 'prose' }, source, reader });
  assert.equal(brief.sha, wiki()[0].sha);
  assert.match(brief.sources[0].files[0].patch, /bind b/);
  assert.equal((await briefFor({ input: { page: 'steady' }, source, reader })).nothing_to_do, true);
  await assert.rejects(briefFor({ input: { page: 'plain' }, source, reader }), /follows nothing/);

  const body = 'The prefix is Ctrl-b, and b is bound too.\n\n<ColesTake>\n\nKeep it.\n\n</ColesTake>\n';
  const revised = await adaptOp({ input: { page: 'prose', base_sha: brief.sha, body, summary: 'The config gained a binding for b; the page now says so.' }, source, reader, propose, now: NOW });
  assert.deepEqual([revised.changed, revised.held_for_review], [true, false]);
  const sent = proposals.at(-1).input;
  assert.equal(sent.title, `docs(prose): bring in step with dx@${B.slice(0, 7)}`);
  assert.equal(parseFrontmatter(sent.changes[0].content).data.follows[0].at, B);
  assert.match(sent.changes[0].content, /\nupdated: 2026-12-01\n/);
  assert.equal(sent.review, false);

  const same = await adaptOp({ input: { page: 'prose', unchanged: true, summary: 'Only a binding the page never mentions was added.' }, source, reader, propose, now: NOW });
  assert.equal(same.changed, false);
  assert.match(proposals.at(-1).input.title, /still true as of dx@/);
  assert.match(proposals.at(-1).input.changes[0].content, /\nupdated: 2026-10-28\n/);

  const big = `${body}\n${Array.from({ length: 30 }, (_, i) => `A new paragraph, number ${i}.`).join('\n\n')}\n`;
  const large = await adaptOp({ input: { page: 'prose', body: big, summary: 'A rewrite of most of the page from the new config.' }, source, reader, propose, now: NOW });
  assert.equal(large.held_for_review, true);
  assert.equal(proposals.at(-1).out.review, true, 'a large revision is opened without the auto-merge label');

  const refuse = (input, want) => assert.rejects(adaptOp({ input: { page: 'prose', summary: 'A summary of the change made.', ...input }, source, reader, propose, now: NOW }), want);
  await refuse({ body: body.replace('Keep it.', 'Drop it.') }, (e) => /ColesTake/.test(e.details.join('\n')));
  await refuse({ body, unchanged: true }, /not both or neither/);
  await refuse({}, /not both or neither/);
  await refuse({ body, base_sha: '9'.repeat(40) }, /changed since the brief/);
  await refuse({ body, summary: 'short' }, /"summary" must say/);
  await refuse({ body: `${body}\nSee [[no-such-page]].\n` }, /does not pass the wiki's checks/);
  await assert.rejects(adaptOp({ input: { page: 'steady', unchanged: true, summary: 'Nothing changed at all here.' }, source, reader, propose }), /nothing to adapt/);
  await assert.rejects(adaptOp({ input: { page: 'prose', unchanged: true, summary: 'Nothing changed at all here.' }, source, reader, propose, open: new Map([['content/prose.mdx', 7]]) }), /#7 already changes prose/);
});

test('linking reads the source first', async () => {
  const { source, reader, propose, proposals } = setup(wiki());
  const out = await linkSource({ input: { page: 'plain', repo: DX, paths: ['base/tmux.conf', 'base/*.sh'] }, source, reader, propose });
  assert.equal(out.dry_run, true);
  assert.deepEqual(parseFrontmatter(proposals.at(-1).input.changes[0].content).data.follows, [{ repo: DX, paths: ['base/tmux.conf', 'base/*.sh'], at: B }]);
  await linkSource({ input: { page: 'plain', repo: DX, paths: ['base/tmux.conf'], at: A }, source, reader, propose });
  assert.equal(parseFrontmatter(proposals.at(-1).input.changes[0].content).data.follows[0].at, A);
  await assert.rejects(linkSource({ input: { page: 'plain', repo: DX, paths: ['base/nope.conf'] }, source, reader, propose }), /names no file/);
  await assert.rejects(linkSource({ input: { page: 'plain', repo: DX, paths: ['../../etc/passwd'] }, source, reader, propose }), (e) => /may not climb out/.test(e.details.join('\n')));
  await assert.rejects(linkSource({ input: { page: 'plain', repo: 'coletebou/dotfiles', paths: ['zshrc'] }, source, reader, propose }), FollowError);
  await assert.rejects(linkSource({ input: { page: 'plain', repo: DX, paths: ['base/tmux.conf'], at: sha('c') }, source, reader, propose }), /is not in coletebou\/dx/);
  await linkSource({ input: { page: 'steady', repo: DX, unfollow: true }, source, reader, propose });
  assert.equal(parseFrontmatter(proposals.at(-1).input.changes[0].content).data.follows, undefined);
  await assert.rejects(linkSource({ input: { page: 'plain', repo: DX, unfollow: true }, source, reader, propose }), /does not follow/);
});

test('a held excerpt is settled through a proposal', async () => {
  const { source, reader, propose, proposals } = setup(wiki());
  await resolveSource({ input: { page: 'held', excerpt: 1, take: 'source' }, source, reader, propose, now: NOW });
  assert.equal(findExcerpts(bodyOf(proposals.at(-1).input.changes[0].content).body)[0].text, '# keys\nbind a\nbind b');
  await resolveSource({ input: { page: 'held', take: 'page' }, source, reader, propose, now: NOW });
  assert.equal(findExcerpts(bodyOf(proposals.at(-1).input.changes[0].content).body)[0].attrs.hash, digest('# keys\nbind a  # mine'));
  await resolveSource({ input: { page: 'held', take: 'unlink' }, source, reader, propose, now: NOW });
  assert.equal(findExcerpts(bodyOf(proposals.at(-1).input.changes[0].content).body).length, 0);
  await assert.rejects(resolveSource({ input: { page: 'held', excerpt: 2, take: 'source' }, source, reader, propose }), /has 1 excerpt/);
  await assert.rejects(resolveSource({ input: { page: 'plain', take: 'source' }, source, reader, propose }), /has 0 excerpts/);
});

test('editing an excerpt by hand through propose_edit is allowed, and said out loud', async () => {
  const { propose } = setup(wiki());
  const out = await propose({ summary: 'Annotate one binding in the quoted block.', changes: [{ slug: 'quoted', edits: [{ find: 'bind a\n```', replace: 'bind a  # mine\n```' }] }] });
  assert.match(out.notes[0], /content\/quoted\.mdx: the excerpt of base\/tmux\.conf is edited by hand in this change, so it will be held/);
  const clean = await propose({ summary: 'Change the sentence above the block.', changes: [{ slug: 'quoted', edits: [{ find: 'Text.', replace: 'Words.' }] }] });
  assert.equal(clean.notes, undefined);
});

test('open proposals are read from the agent-edit branches', async () => {
  const request = async (method, route) => {
    if (route.includes('/pulls?')) return [{ number: 4, head: { ref: 'agent-edit/tmux-1' } }, { number: 5, head: { ref: 'feat/x' } }];
    if (route.includes('/pulls/4/files')) return [{ filename: 'content/tmux.mdx' }];
    throw new Error(`unexpected ${route}`);
  };
  assert.deepEqual([...(await openProposals({ request, repo: { owner: 'o', name: 'n' } }))], [['content/tmux.mdx', 4]]);
  assert.equal((await openProposals({ request: null, repo: {} })).size, 0);
});

test('an adaptation records the commit the agent read, not one that arrived since', async () => {
  const { source, reader, propose } = setup(wiki());
  const brief = await briefFor({ input: { page: 'prose' }, source, reader });
  assert.deepEqual(brief.heads, { [DX]: B });
  const body = 'The prefix is Ctrl-b, and b is bound too.\n\n<ColesTake>\n\nKeep it.\n\n</ColesTake>\n';
  const go = (heads) => proposeAdaptation({ input: { page: 'prose', body, heads, summary: 'The config gained a binding for b; the page now says so.' }, source, reader, propose, parseMdx: (b) => mdx.parse(b), now: NOW });
  assert.equal((await go(brief.heads)).changed, true);
  // The source moved again while the agent worked: what it never read is not marked as handled.
  await assert.rejects(go({ [DX]: A }), /moved again since the brief/);
  await assert.rejects(go(undefined), /"heads"/);
  await assert.rejects(go({}), /"heads"/);
});

test('a page waiting on its pull request does not use up the limit', () => {
  const behind = ['a', 'b', 'c', 'd'].map((slug) => ({ slug }));
  const open = new Map([['content/a.mdx', 7], ['content/c.mdx', 9]]);
  const q = adaptationQueue({ behind, open, limit: 1 });
  // One page a run: the first that is free, not the first in the list.
  assert.deepEqual(q.todo.map((p) => p.slug), ['b']);
  assert.deepEqual(q.waiting, [{ slug: 'a', pull_request: 7 }, { slug: 'c', pull_request: 9 }]);
  assert.equal(q.left, 1);
  assert.deepEqual(adaptationQueue({ behind, limit: 5 }), { todo: behind, waiting: [], left: 0 });
});

test('a file GitHub gives no patch for is still shown to the agent, and one too large to show holds the page for review', async () => {
  const noPatch = (a, b) => {
    const gh = fakeGitHub({ [DX]: { head: B, patches: false, commits: { [A]: { 'base/tmux.conf': a }, [B]: { 'base/tmux.conf': b } } } });
    const s = setup(wiki());
    return { ...s, reader: createReader({ request: gh.request }) };
  };
  // GitHub leaves patches out of a large comparison: the difference is worked out here instead.
  const small = noPatch(CONF_A, CONF_B);
  const [file] = (await briefFor({ input: { page: 'prose' }, source: small.source, reader: small.reader })).sources[0].files;
  assert.match(file.patch, /^\+bind b$/m);
  assert.equal(file.incomplete, false);
  assert.equal(file.note, undefined, 'a file sent whole needs no note');
  const ok = await adaptOp({ input: { page: 'prose', unchanged: true, summary: 'Only a binding the page never mentions was added.' }, ...small });
  assert.deepEqual([ok.held_for_review, ok.unread], [false, []]);

  const long = (word) => `${Array.from({ length: 3000 }, (_, i) => `${word} line ${i} ${'x'.repeat(40)}`).join('\n')}\n`;

  // A long file with a small change is sent as its difference alone. That difference is all of it, and the brief
  // says so: left unsaid, an agent reports the missing text as a file it could not read.
  const grown = noPatch(long('same'), `${long('same')}bind b\n`);
  const [longFile] = (await briefFor({ input: { page: 'prose' }, source: grown.source, reader: grown.reader })).sources[0].files;
  assert.deepEqual([longFile.current, longFile.patch_cut, longFile.incomplete], [null, false, false]);
  assert.match(longFile.patch, /^\+bind b$/m);
  assert.equal(longFile.note, 'Too long to include whole. The patch is the complete difference, so this file was shown in full.');

  // A file that is both too long to send whole and changed too much to send as a difference was not read:
  // the page is not quietly marked as in step with it.
  const huge = noPatch(long('old'), long('new'));
  const [cutFile] = (await briefFor({ input: { page: 'prose' }, source: huge.source, reader: huge.reader })).sources[0].files;
  assert.deepEqual([cutFile.current, cutFile.patch_cut, cutFile.incomplete], [null, true, true]);
  assert.equal(cutFile.note, undefined);
  const held = await adaptOp({ input: { page: 'prose', unchanged: true, summary: 'Nothing in what was shown bears on the page.' }, ...huge });
  assert.deepEqual([held.held_for_review, held.unread], [true, ['coletebou/dx: base/tmux.conf']]);
  const sent = huge.proposals.at(-1);
  assert.equal(sent.out.review, true, 'opened without the auto-merge label');
  assert.match(sent.input.summary, /not shown to the agent in full[^\n]*base\/tmux\.conf/i);
});
