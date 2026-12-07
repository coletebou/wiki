// Following sources: the pure rules (lib/follow.mjs) and the reader over an in-memory GitHub (lib/follow-reader.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProcessor } from '@mdx-js/mdx';
import {
  FollowError, LARGE_CHANGE, adaptPage, adapterPrompt, changeOf, changeRatio, changedPaths, digest, excerptBlock, excerptState, findExcerpts, globToRegExp, langOf, lineDiff,
  matchPaths, newExcerpt, parseAdapterReply, pathProblem, protectedParts, refreshExcerpts, resolveExcerpt, setFollows, setUpdated, sliceSource, validateFollows,
} from '../lib/follow.mjs';
import { adaptationBrief, createReader, followStatus } from '../lib/follow-reader.mjs';
import { parseFrontmatter } from '../lib/frontmatter.mjs';
import { validateFrontmatter } from '../lib/schema.mjs';
import { validatePages } from '../lib/validate.mjs';
import { bodyOf } from '../lib/wikilinks.mjs';
import { fakeGitHub, sha } from './helpers/fake-github.mjs';

const A = sha('a');
const B = sha('b');
const DX = 'coletebou/dx';
const NOW = new Date('2026-12-01T12:00:00Z');

const page = (slug, { follows, body = 'Intro line.\n', updated = '2026-10-28' } = {}) => {
  const block = follows ? `follows:\n${follows.map((f) => `  - repo: ${f.repo}\n    paths: [${f.paths.join(', ')}]\n    at: ${f.at}\n`).join('')}` : '';
  const source = `---\ntitle: ${slug}\nsummary: A page used by the follow tests, long enough to pass.\ntable: shell\nfolio: 7\nupdated: ${updated}\n${block}---\n\n${body}`;
  const { body: b, offset } = bodyOf(source);
  return { slug, file: `${slug}.mdx`, source, data: parseFrontmatter(source).data, body: b, offset, sha: 'x'.repeat(40) };
};

test('follows: the shape a page may record', () => {
  assert.deepEqual(validateFollows([{ repo: DX, paths: ['base/tmux.conf', 'base/tmux-*.sh', 'docs/**'], at: A }]), []);
  const bad = (f, want) => assert.match(validateFollows([{ repo: DX, paths: ['a'], at: A, ...f }]).join('\n'), want);
  bad({ repo: 'coletebou/dotfiles' }, /repo must be one of/);
  bad({ repo: 'someone/else' }, /repo must be one of/);
  bad({ paths: ['../secrets'] }, /may not climb out/);
  bad({ paths: ['/etc/passwd'] }, /not a path within a repository/);
  bad({ paths: ['a b'] }, /not a path within a repository/);
  bad({ paths: ['x**y/z'] }, /\*\* must be a whole name/);
  bad({ paths: [] }, /at least one file/);
  bad({ paths: ['a', 'a'] }, /twice/);
  bad({ at: 'abc123' }, /full commit id/);
  bad({ at: 1234 }, /full commit id/);
  bad({ note: 'x' }, /unknown key "note"/);
  assert.match(validateFollows([{ repo: DX, paths: ['a'], at: A }, { repo: DX, paths: ['b'], at: A }]).join('\n'), /listed twice/);
  assert.match(validateFollows([]).join('\n'), /must be a list/);
  // The frontmatter check carries the same rules.
  assert.match(validateFrontmatter({ ...page('p').data, follows: [{ repo: 'x/y', paths: ['a'], at: A }] }).join('\n'), /repo must be one of/);
  assert.deepEqual(validateFrontmatter(page('p', { follows: [{ repo: DX, paths: ['base/tmux.conf'], at: A }] }).data), []);
  assert.equal(pathProblem('base/*.sh'), '"base/*.sh": a single file is needed here, not a pattern');
});

test('globs name files, and a change is told from two trees', () => {
  assert.ok(globToRegExp('base/tmux-*.sh').test('base/tmux-vitals.sh'));
  assert.ok(!globToRegExp('base/tmux-*.sh').test('base/x/tmux-vitals.sh'));
  assert.ok(globToRegExp('docs/**').test('docs/a/b.md'));
  assert.ok(globToRegExp('**/*.md').test('README.md'));
  assert.ok(globToRegExp('**/*.md').test('a/b/c.md'));
  assert.ok(!globToRegExp('a.b').test('axb'));
  const before = new Map([['base/tmux.conf', '1'], ['base/tmux-a.sh', '2'], ['base/gone.sh', '3'], ['other', '4']]);
  const after = new Map([['base/tmux.conf', '9'], ['base/tmux-a.sh', '2'], ['base/tmux-new.sh', '5'], ['other', '0']]);
  assert.deepEqual([...matchPaths(['base/tmux.conf', 'base/tmux-*.sh'], before).keys()], ['base/tmux-a.sh', 'base/tmux.conf']);
  assert.deepEqual(changedPaths(['base/tmux.conf', 'base/tmux-*.sh', 'base/gone.sh'], before, after), [
    { path: 'base/gone.sh', status: 'removed' },
    { path: 'base/tmux-new.sh', status: 'added' },
    { path: 'base/tmux.conf', status: 'modified' },
  ]);
  assert.deepEqual(changedPaths(['base/tmux-a.sh'], before, after), []);
});

test('a slice starts at the one line that holds `from` and stops before `to`', () => {
  const file = '# top\n\n# keys\nbind a\nbind b\n\n# mouse\nset mouse on\n';
  assert.deepEqual(sliceSource(file, { from: '# keys', to: '# mouse' }), { text: '# keys\nbind a\nbind b', start: 3, end: 5 });
  assert.equal(sliceSource(file, { from: '# mouse' }).text, '# mouse\nset mouse on');
  assert.equal(sliceSource(file, { to: '# keys' }).text, '# top');
  assert.equal(sliceSource('a\r\nb\r\n').text, 'a\nb');
  assert.throws(() => sliceSource(file, { from: 'bind' }), /2 lines of the file contain/);
  assert.throws(() => sliceSource(file, { from: 'nowhere' }), /no line of the file contains/);
  assert.throws(() => sliceSource(file, { from: '# mouse', to: '# keys' }), /no line after the first contains/);
  assert.throws(() => sliceSource('\n\n'), /empty/);
  assert.throws(() => sliceSource('a\u0000b'), /not text/);
  assert.throws(() => sliceSource(Array(200).fill('x').join('\n')), /narrow it/);
  assert.equal(langOf('base/tmux.conf'), 'tmux');
  assert.equal(langOf('base/zshrc'), 'zsh');
  assert.equal(langOf('base/claude/statusline.sh'), 'sh');
  assert.equal(langOf('LICENSE'), 'text');
});

test('an excerpt is found only in its one form, and written back the same', () => {
  const block = newExcerpt({ repo: DX, path: 'base/tmux.conf', from: '# keys', to: '# mouse', at: A, text: 'bind a\nbind b' });
  assert.equal(block, `<Excerpt repo="${DX}" path="base/tmux.conf" from="# keys" to="# mouse" at="${A}" hash="${digest('bind a\nbind b')}">\n\n\`\`\`tmux\nbind a\nbind b\n\`\`\`\n\n</Excerpt>`);
  const body = `Before.\n\n${block}\n\nAfter.\n\n\`\`\`mdx\n<Excerpt repo="x">\n\`\`\`\n`;
  const [e, ...rest] = findExcerpts(body);
  assert.equal(rest.length, 0, 'an <Excerpt> shown inside a code block is not one');
  assert.equal(e.line, 3);
  assert.equal(e.text, 'bind a\nbind b');
  assert.equal(e.info, 'tmux');
  assert.equal(e.raw, block);
  assert.equal(body.slice(e.index, e.end), block);
  assert.equal(excerptBlock(e), block);
  // Text with a fence of its own gets a longer one.
  const fenced = newExcerpt({ repo: DX, path: 'README.md', at: A, text: 'See:\n```sh\nls\n```' });
  assert.match(fenced, /\n````markdown\nSee:/);
  assert.equal(findExcerpts(fenced)[0].text, 'See:\n```sh\nls\n```');
  // Anything else is reported, never guessed at.
  for (const broken of [
    '<Excerpt repo="a"\n  path="b">\n\n```\nx\n```\n\n</Excerpt>',
    '<Excerpt repo="a" path="b">\n```\nx\n```\n</Excerpt>',
    '<Excerpt repo="a" path="b">\n\n```\nx\n```\n\nmore\n\n</Excerpt>',
    '<Excerpt repo="a" repo="b">\n\n```\nx\n```\n\n</Excerpt>',
    '<Excerpt repo=\'a\'>\n\n```\nx\n```\n\n</Excerpt>',
    '<Excerpt repo="a" path="b">\n\n```\nx\n',
  ]) {
    assert.ok(findExcerpts(broken)[0].problem, broken);
  }
});

test('an excerpt is in step, behind, held or broken', () => {
  const [e] = findExcerpts(newExcerpt({ repo: DX, path: 'base/tmux.conf', at: A, text: 'bind a' }));
  assert.equal(excerptState(e, { text: 'bind a\n' }).state, 'in-step');
  assert.equal(excerptState(e, { text: 'bind b' }).state, 'behind');
  assert.equal(excerptState(e, { error: 'gone' }).state, 'broken');
  const [edited] = findExcerpts(excerptBlock({ attrs: e.attrs, info: e.info, text: 'bind a # mine' }));
  assert.equal(excerptState(edited, { text: 'bind b' }).state, 'held');
  assert.equal(excerptState(edited, { text: 'bind a # mine' }).state, 'in-step', 'an edit that matches the source is in step');
  assert.equal(excerptState({ ...e, attrs: { ...e.attrs, repo: 'x/y' } }, { text: 'bind a' }).state, 'broken');
});

test('setFollows rewrites only its own block of the frontmatter', () => {
  const p = page('tmux');
  const one = setFollows(p.source, [{ repo: DX, paths: ['base/tmux.conf', 'base/tmux-*.sh'], at: A }]);
  assert.deepEqual(parseFrontmatter(one).data.follows, [{ repo: DX, paths: ['base/tmux.conf', 'base/tmux-*.sh'], at: A }]);
  assert.equal(one.replace(/follows:\n(?: .*\n)+/, ''), p.source, 'nothing else moved');
  // An existing block in another YAML style is replaced where it stood.
  const styled = p.source.replace('table: shell\n', `follows:\n- repo: ${DX}\n  paths:\n  - a\n  at: ${B}\n\ntable: shell\n`);
  const two = setFollows(styled, [{ repo: DX, paths: ['b'], at: A }]);
  assert.deepEqual(parseFrontmatter(two).data.follows, [{ repo: DX, paths: ['b'], at: A }]);
  assert.match(two, /at: a{40}\n\ntable: shell\n/);
  assert.equal(parseFrontmatter(two).data.table, 'shell');
  assert.equal(setFollows(one, []), p.source);
  // A commit id that YAML would read as a number is quoted.
  const digits = '1'.repeat(40);
  assert.equal(parseFrontmatter(setFollows(p.source, [{ repo: DX, paths: ['a'], at: digits }])).data.follows[0].at, digits);
  const e = `12e${'3'.repeat(37)}`;
  assert.equal(parseFrontmatter(setFollows(p.source, [{ repo: DX, paths: ['a'], at: e }])).data.follows[0].at, e);
  assert.match(setUpdated(p.source, '2026-12-01'), /\nupdated: 2026-12-01\n/);
});

test('refreshing rewrites what is behind and leaves what is held', () => {
  const behind = newExcerpt({ repo: DX, path: 'a.sh', at: A, text: 'old a' });
  const held = excerptBlock({ attrs: { repo: DX, path: 'b.sh', at: A, hash: digest('old b') }, info: 'sh', text: 'my b' });
  const p = page('two', { body: `One.\n\n${behind}\n\nTwo.\n\n${held}\n\nThree.\n` });
  const [e1, e2] = findExcerpts(p.body);
  const states = [
    { excerpt: e1, state: 'behind', slice: { text: 'new a\nmore' }, head: B },
    { excerpt: e2, state: 'held', slice: { text: 'new b' }, head: B },
  ];
  const out = refreshExcerpts(p, states, NOW);
  assert.match(out.content, /\nupdated: 2026-12-01\n/);
  const [n1, n2] = findExcerpts(bodyOf(out.content).body);
  assert.equal(n1.text, 'new a\nmore');
  assert.equal(n1.attrs.at, B);
  assert.equal(n1.attrs.hash, digest('new a\nmore'));
  assert.equal(n2.raw, held, 'the held excerpt is byte for byte as it was');
  assert.match(out.content, /One\.\n\n<Excerpt[\s\S]*Two\.\n\n<Excerpt[\s\S]*Three\.\n$/);
  assert.equal(refreshExcerpts(p, [{ ...states[0], state: 'in-step' }, states[1]], NOW), null);
});

test('a held excerpt is settled one of three ways', () => {
  const held = excerptBlock({ attrs: { repo: DX, path: 'b.sh', at: A, hash: digest('old b') }, info: 'sh', text: 'my b' });
  const p = page('held', { body: `One.\n\n${held}\n\nTwo.\n` });
  const state = { excerpt: findExcerpts(p.body)[0], state: 'held', slice: { text: 'new b' }, head: B };
  const taken = findExcerpts(bodyOf(resolveExcerpt(p, state, 'source', NOW)).body)[0];
  assert.deepEqual([taken.text, taken.attrs.at, taken.attrs.hash], ['new b', B, digest('new b')]);
  const kept = findExcerpts(bodyOf(resolveExcerpt(p, state, 'page', NOW)).body)[0];
  assert.deepEqual([kept.text, kept.attrs.hash], ['my b', digest('my b')]);
  assert.equal(excerptState(kept, { text: 'newer b' }).state, 'behind', 'kept text is replaced when its source next changes');
  const unlinked = resolveExcerpt(p, state, 'unlink', NOW);
  assert.equal(findExcerpts(bodyOf(unlinked).body).length, 0);
  assert.match(unlinked, /One\.\n\n```sh\nmy b\n```\n\nTwo\.\n$/);
  assert.throws(() => resolveExcerpt(p, { ...state, slice: undefined, problem: 'gone' }, 'source', NOW), /cannot be read/);
  assert.throws(() => resolveExcerpt(p, state, 'both', NOW), /take must be/);
});

test('an adaptation moves `at`, and may not touch what is protected', () => {
  const excerpt = newExcerpt({ repo: DX, path: 'a.sh', at: A, text: 'echo a' });
  const body = `Prefix is Ctrl-b.\n\n<ColesTake>\n\nKeep the stock prefix.\n\n</ColesTake>\n\nIt costs <Price id="x" />.\n\n${excerpt}\n\nEnd.\n`;
  const p = page('tmux', { follows: [{ repo: DX, paths: ['base/tmux.conf'], at: A }], body });
  const heads = new Map([[DX, B]]);

  const still = adaptPage(p, { heads, now: NOW });
  assert.equal(still.changed, false);
  assert.equal(parseFrontmatter(still.content).data.follows[0].at, B);
  assert.match(still.content, /\nupdated: 2026-10-28\n/, 'a page that did not change keeps its date');
  assert.equal(still.content.replace(B, A), p.source);

  const revised = adaptPage(p, { body: body.replace('Ctrl-b', 'Ctrl-a'), heads, now: NOW, parseMdx });
  assert.equal(revised.changed, true);
  assert.equal(revised.large, false);
  assert.match(revised.content, /\nupdated: 2026-12-01\n[\s\S]*Prefix is Ctrl-a\./);
  assert.deepEqual(parseFrontmatter(revised.content).data.title, 'tmux');

  const refused = (next, want) => assert.throws(() => adaptPage(p, { body: next, heads, now: NOW, parseMdx }), (e) => e instanceof FollowError && want.test(e.details.join('\n')));
  refused(body.replace('Keep the stock prefix.', 'Change the prefix.'), /ColesTake/);
  refused(body.replace(/<ColesTake>[\s\S]*<\/ColesTake>\n\n/, ''), /ColesTake/);
  refused(body.replace('echo a', 'echo b'), /Excerpt/);
  refused(body.replace('<Price id="x" />', '$5'), /Price/);
  assert.throws(() => adaptPage(p, { body: '   \n', heads, now: NOW, parseMdx }), /empty/);
  assert.throws(() => adaptPage(p, { body: `---\ntitle: x\n---\n${body}`, heads, now: NOW, parseMdx }), /body only/);
  assert.throws(() => adaptPage(page('none'), { heads, now: NOW, parseMdx }), /follows nothing/);

  const rewritten = adaptPage(p, { body: `${body}\n${Array.from({ length: 40 }, (_, i) => `New line ${i}.`).join('\n\n')}\n`, heads, now: NOW, parseMdx });
  assert.equal(rewritten.large, true);
  assert.ok(changeRatio('a\nb\nc', 'a\nb\nc') === 0 && changeRatio('a', 'b') === 1 && LARGE_CHANGE > 0);
  assert.deepEqual(changeOf('one two three', 'one 2 three'), { ratio: 1 - 4 / 6, words: 2 });
  // A component named inside a code block is not a component.
  assert.deepEqual(protectedParts('```mdx\n<ColesTake>\nx\n</ColesTake>\n<Price id="y" />\n```\n', parseMdx).takes, []);
});

test('the page rules know an excerpt and a follows list', async () => {
  const good = newExcerpt({ repo: DX, path: 'base/tmux.conf', at: A, text: 'bind a' });
  const mk = (slug, body, data = {}) => ({ slug, source: `---\n---\n${body}`, body, offset: 2, data: { title: slug, summary: 'A summary that is long enough to pass.', table: 'shell', folio: slug.length, updated: '2026-10-28', ...data } });
  const problems = await validatePages({
    pages: [
      mk('fine', `Text.\n\n${good}\n`, { follows: [{ repo: DX, paths: ['base/tmux.conf'], at: A }] }),
      mk('badattr', `Text.\n\n${good.replace(`repo="${DX}"`, 'repo="evil/repo"').replace('hash="', 'onclick="x" hash="')}\n`),
      mk('nested', `- item\n\n  <Excerpt repo="${DX}" path="a" at="${A}" hash="${'0'.repeat(16)}">\n\n  \`\`\`\n  x\n  \`\`\`\n\n  </Excerpt>\n`),
      mk('unclosed', `<Excerpt repo="${DX}" path="a" at="${A}" hash="${'0'.repeat(16)}">\n\ntext, not code\n\n</Excerpt>\n`),
      mk('follower', 'Text.', { follows: [{ repo: DX, paths: ['../x'], at: 'short' }] }),
    ],
    parseMdx: (b) => createProcessor({ format: 'mdx' }).parse(b),
  });
  assert.equal(problems.has('fine'), false, JSON.stringify(problems.get('fine')));
  const msgs = (slug) => (problems.get(slug) ?? []).map((p) => p.msg).join('\n');
  assert.match(msgs('badattr'), /must be one of/);
  assert.match(msgs('badattr'), /may not have a onclick attribute/);
  assert.match(msgs('nested'), /at the start of a line/);
  assert.match(msgs('unclosed'), /one fenced code block/);
  assert.match(msgs('follower'), /may not climb out/);
  assert.match(msgs('follower'), /full commit id/);
});

test('an agent\'s reply is read strictly', () => {
  assert.deepEqual(parseAdapterReply('SUMMARY: The prefix key moved to Ctrl-a.\n<<<BODY\n\nPrefix is Ctrl-a.\nBODY>>>\n'), { summary: 'The prefix key moved to Ctrl-a.', body: '\nPrefix is Ctrl-a.' });
  assert.deepEqual(parseAdapterReply('SUMMARY: Only comments changed in the file.\nUNCHANGED\n'), { summary: 'Only comments changed in the file.', unchanged: true });
  assert.throws(() => parseAdapterReply('UNCHANGED'), /no SUMMARY/);
  assert.throws(() => parseAdapterReply('SUMMARY: Something changed in the file.\nHere is the page...'), /neither UNCHANGED nor a body/);
  const prompt = adapterPrompt({ slug: 's', title: 'T', instructions: 'RULES', source: 'PAGE', sources: [{ repo: DX, files: [{ path: 'a', status: 'modified', patch: '@@', current: 'x', url: 'u' }] }] });
  assert.match(prompt, /RULES[\s\S]*<<<BODY[\s\S]*"patch": "@@"[\s\S]*PAGE$/);
  assert.doesNotMatch(prompt, /"note"|"incomplete"/);
  const long = adapterPrompt({ slug: 's', title: 'T', instructions: 'RULES', source: 'PAGE', sources: [{ repo: DX, files: [{ path: 'a', status: 'modified', patch: '@@', current: null, incomplete: false, note: 'WHOLE', url: 'u' }] }] });
  assert.match(long, /"current": null,\n\s+"note": "WHOLE"/);
});

// ── The reader ────────────────────────────────────────────────────────────────────────────────────────────────────

const world = () =>
  fakeGitHub({
    [DX]: {
      head: B,
      commits: {
        [A]: { 'base/tmux.conf': '# keys\nbind a\n# mouse\nset mouse on\n', 'base/aliases.sh': 'alias g=git\n', 'docs/old.md': 'old\n' },
        [B]: { 'base/tmux.conf': '# keys\nbind a\nbind b\n# mouse\nset mouse on\n', 'base/aliases.sh': 'alias g=git\n', 'docs/new.md': 'new\n' },
      },
      dates: { [A]: '2026-10-20T00:00:00Z', [B]: '2026-11-20T00:00:00Z' },
    },
    'coletebou/drover': { private: true, head: A, commits: { [A]: { 'README.md': 'secret plans\n' } } },
  });

test('only a listed, public repository is ever read', async () => {
  const gh = world();
  const reader = createReader({ request: gh.request });
  await assert.rejects(reader.head('coletebou/dotfiles'), /not a repository this wiki may follow/);
  await assert.rejects(reader.file('someone/else', A, 'x'), /not a repository this wiki may follow/);
  assert.deepEqual(gh.calls, [], 'an unlisted repository is refused before anything is asked of GitHub');
  // Listed, but private at the moment it is read: its visibility is all that is ever asked.
  await assert.rejects(reader.file('coletebou/drover', A, 'README.md'), /not public/);
  await assert.rejects(reader.tree('coletebou/drover', A), /not public/);
  await assert.rejects(reader.compare('coletebou/drover', A, A), /not public/);
  await assert.rejects(reader.commitBefore('coletebou/drover', '2026-12-01T00:00:00Z'), /not public/);
  assert.deepEqual(gh.calls, ['GET /repos/coletebou/drover']);
  // Listed but gone (or a token that cannot see it): the same refusal, not a crash.
  await assert.rejects(createReader({ request: gh.request }).head('coletebou/tide'), /cannot be read/);
});

test('status: in step, behind, held and broken, read from the repositories', async () => {
  const gh = world();
  const reader = createReader({ request: gh.request });
  const fresh = newExcerpt({ repo: DX, path: 'base/tmux.conf', from: '# keys', to: '# mouse', at: B, text: '# keys\nbind a\nbind b' });
  const stale = newExcerpt({ repo: DX, path: 'base/tmux.conf', from: '# keys', to: '# mouse', at: A, text: '# keys\nbind a' });
  const edited = excerptBlock({ attrs: { repo: DX, path: 'base/tmux.conf', from: '# keys', to: '# mouse', at: A, hash: digest('# keys\nbind a') }, info: 'tmux', text: '# keys\nbind a  # mine' });
  const lost = newExcerpt({ repo: DX, path: 'base/tmux.conf', from: '# gone', at: A, text: 'x' });
  const pages = [
    page('plain'),
    page('behind', { follows: [{ repo: DX, paths: ['base/tmux.conf', 'docs/**'], at: A }] }),
    page('instep', { follows: [{ repo: DX, paths: ['base/aliases.sh'], at: A }], body: `Text.\n\n${fresh}\n` }),
    page('excerpts', { body: `${stale}\n\n${edited}\n\n${lost}\n` }),
    page('nofile', { follows: [{ repo: DX, paths: ['base/nope.conf'], at: A }] }),
    page('nocommit', { follows: [{ repo: DX, paths: ['base/tmux.conf'], at: sha('c') }] }),
    page('private', { follows: [{ repo: 'coletebou/drover', paths: ['README.md'], at: A }] }),
  ];
  const status = await followStatus({ pages, reader });
  const by = Object.fromEntries(status.map((s) => [s.slug, s]));
  assert.equal(by.plain, undefined, 'a page that follows nothing is left out');
  assert.equal(by.behind.state, 'behind');
  assert.deepEqual(by.behind.follows[0].changed, [
    { path: 'base/tmux.conf', status: 'modified' },
    { path: 'docs/new.md', status: 'added' },
    { path: 'docs/old.md', status: 'removed' },
  ]);
  assert.equal(by.behind.follows[0].compare, `https://github.com/${DX}/compare/${A}...${B}`);
  assert.equal(by.instep.state, 'in-step', 'the repository moved, but not the file this page follows');
  assert.deepEqual(by.excerpts.excerpts.map((e) => e.state), ['behind', 'held', 'broken']);
  assert.equal(by.excerpts.state, 'broken');
  assert.equal(by.excerpts.excerpts[0].slice.text, '# keys\nbind a\nbind b');
  assert.match(by.excerpts.excerpts[0].url, /blob\/b{40}\/base\/tmux\.conf#L1-L3$/);
  assert.match(by.excerpts.excerpts[2].problem, /no line of the file contains/);
  assert.match(by.nofile.follows[0].problem, /names no file/);
  assert.match(by.nocommit.follows[0].problem, /is not in coletebou\/dx/);
  assert.match(by.private.follows[0].problem, /not public/);
  assert.ok(!gh.calls.some((c) => c.startsWith('GET /repos/coletebou/drover/')), 'nothing of a private repository is read');
  assert.deepEqual((await followStatus({ pages, reader, only: ['instep'] })).map((s) => s.slug), ['instep']);
  // Each tree is asked for once however many pages need it.
  assert.equal(gh.calls.filter((c) => c.includes(`/git/trees/${B}`)).length, 1);
});

test('the brief for an agent carries the difference and the file as it is now', async () => {
  const gh = world();
  const reader = createReader({ request: gh.request });
  const p = page('behind', { follows: [{ repo: DX, paths: ['base/tmux.conf', 'docs/**'], at: A }] });
  const [status] = await followStatus({ pages: [p], reader });
  const brief = await adaptationBrief({ page: p, status, reader });
  assert.equal(brief.slug, 'behind');
  assert.equal(brief.source, p.source);
  const [src] = brief.sources;
  assert.deepEqual([src.repo, src.from, src.to], [DX, A, B]);
  assert.deepEqual(src.commits, [`${B.slice(0, 7)} change the files`]);
  const conf = src.files.find((f) => f.path === 'base/tmux.conf');
  assert.match(conf.patch, /\+# keys\nbind a\nbind b/);
  assert.match(conf.current, /bind b/);
  assert.equal(src.files.find((f) => f.path === 'docs/old.md').current, null);
  const instep = page('instep', { follows: [{ repo: DX, paths: ['base/aliases.sh'], at: A }] });
  assert.equal(await adaptationBrief({ page: instep, status: (await followStatus({ pages: [instep], reader }))[0], reader }), null);
  assert.equal(await reader.commitBefore(DX, '2026-10-28T23:59:59Z'), A);
});

// ── Found by review: each of these passed before it was fixed ─────────────────────────────────────────────────────

const parseMdx = (b) => createProcessor({ format: 'mdx' }).parse(b);

test('a protected part cannot be hidden in a comment and replaced beside it', () => {
  const excerpt = newExcerpt({ repo: DX, path: 'a.sh', at: A, text: 'echo a' });
  const body = `Prefix is Ctrl-b.\n\n<ColesTake>\n\nKeep the stock prefix.\n\n</ColesTake>\n\nIt costs <Price id="x" />.\n\n${excerpt}\n\nEnd.\n`;
  const p = page('tmux', { follows: [{ repo: DX, paths: ['base/tmux.conf'], at: A }], body });
  const heads = new Map([[DX, B]]);
  const refused = (next, want) => assert.throws(() => adaptPage(p, { body: next, heads, now: NOW, parseMdx }), (e) => e instanceof FollowError && want.test((e.details ?? [e.message]).join('\n')), next.slice(0, 80));
  // The old take kept as a comment, a new one written with a space the pattern did not match.
  refused(body.replace(/<ColesTake>[\s\S]*<\/ColesTake>/, '{/* <ColesTake>\n\nKeep the stock prefix.\n\n</ColesTake> */}\n\n<ColesTake >\n\nChange the prefix.\n\n</ColesTake>'), /ColesTake/);
  // A take invented where there was none, hidden the same way.
  refused(`${body}\n<ColesTake >\n\nAn opinion Cole never gave.\n\n</ColesTake>\n`, /ColesTake/);
  // A price swapped behind a comment.
  refused(body.replace('<Price id="x" />', '{/* <Price id="x" /> */}<Price id="y"></Price>'), /Price/);
  // An excerpt moved into a comment, so it is no longer on the page.
  refused(body.replace(excerpt, `{/* ${excerpt} */}`), /Excerpt/);
  // A revision that leaves them alone still passes, wherever the words around them move.
  assert.equal(adaptPage(p, { body: body.replace('Ctrl-b', 'Ctrl-a').replace('End.', 'The end.'), heads, now: NOW, parseMdx }).changed, true);
  assert.throws(() => adaptPage(p, { body, heads, now: NOW }), /parser/);
});

test('a rewrite cannot pass as a small change by keeping the same lines', () => {
  const lines = ['The prefix key is Ctrl-b.', 'Alt keys move between windows.', 'A new window opens on the same server.', 'The mouse selects and copies.',
    'Splits inherit the working folder.', 'Sessions are restored after a restart.', 'The status line shows each agent.', 'Plugins load from one manager.'];
  assert.ok(changeRatio(lines.join('\n'), [...lines].reverse().join('\n')) > LARGE_CHANGE, 'every line moved');
  const long = `${'The prefix key is Ctrl-b and it is pressed before every other key in the keymap. '.repeat(8)}`;
  const page6 = ['One.', 'Two.', long, 'Four.', 'Five.', 'Six.'];
  const rewritten = [...page6];
  rewritten[2] = 'Nothing here is what the page said before; it now describes another program entirely. '.repeat(8);
  assert.ok(changeRatio(page6.join('\n'), rewritten.join('\n')) > LARGE_CHANGE, 'one long paragraph replaced');
  // A sentence added to a re-wrapped paragraph is still a small change.
  const para = 'Alt bindings only work if the terminal sends Alt as a modifier. Two settings make that true on every machine Cole uses. '.repeat(6);
  assert.ok(changeRatio(para.replace(/(.{100})/g, '$1\n'), `${para} One more sentence about tmux 3.5.`.replace(/(.{90})/g, '$1\n')) < 0.15);
});

test('setFollows keeps a comment inside its block and quotes names YAML would misread', () => {
  const base = page('tmux').source;
  const commented = base.replace('table: shell\n', `follows:\n  - repo: ${DX}\n    paths: [a]\n    at: ${A}\n# the drover files\n  - repo: coletebou/drover\n    paths: [b]\n    at: ${B}\ntable: shell\n`);
  const kept = setFollows(commented, [{ repo: DX, paths: ['a'], at: A }]);
  assert.deepEqual(parseFrontmatter(kept).data.follows, [{ repo: DX, paths: ['a'], at: A }]);
  assert.equal(parseFrontmatter(kept).data.table, 'shell');
  const odd = ['@types/x', 'null', '1e3', 'true', '.github/workflows/ci.yml', 'base/tmux.conf'];
  assert.deepEqual(parseFrontmatter(setFollows(base, [{ repo: DX, paths: odd, at: A }])).data.follows[0].paths, odd);
});

test('the reader checks a commit and a path itself before asking GitHub for them', async () => {
  const gh = world();
  const reader = createReader({ request: gh.request });
  const away = '../../../../coletebou/drover/git/trees/main';
  await assert.rejects(reader.tree(DX, away), /not a commit id/);
  await assert.rejects(reader.file(DX, A, '../../../coletebou/drover/contents/README.md'), /may not climb out/);
  await assert.rejects(reader.file(DX, 'main', 'base/tmux.conf'), /not a commit id/);
  await assert.rejects(reader.compare(DX, A, `${B}/../../x`), /not a commit id/);
  await assert.rejects(reader.commitBefore(DX, 'yesterday&sha=x'), /not a date/);
  assert.ok(!gh.calls.some((c) => c.includes('drover') || c.includes('..')), gh.calls.join('\n'));
  // A page that carries such values is broken, and nothing is asked on its behalf.
  const before = gh.calls.length;
  const evil = [
    { slug: 'evil', data: { follows: [{ repo: DX, paths: ['base/tmux.conf'], at: away }] }, body: '' },
    { slug: 'evil2', data: {}, body: `<Excerpt repo="${DX}" path="../../../coletebou/drover/contents/README.md" at="${A}" hash="${'0'.repeat(16)}">\n\n\`\`\`\nx\n\`\`\`\n\n</Excerpt>\n` },
  ];
  const status = await followStatus({ pages: evil, reader });
  assert.deepEqual(status.map((s) => s.state), ['broken', 'broken']);
  assert.deepEqual(gh.calls.slice(before).filter((c) => !/^GET \/repos\/coletebou\/dx(\/branches\/master)?$/.test(c)), []);
});

test('a line diff shows what was added and removed, with a little around it', () => {
  const lines = (n, change = {}) => `${Array.from({ length: n }, (_, i) => change[i + 1] ?? `line ${i + 1}`).join('\n')}\n`;
  assert.equal(lineDiff(lines(30), lines(30)), '');
  const d = lineDiff(lines(30), `${lines(30, { 3: 'three' })}last\n`);
  // Two changes far apart are two hunks, each with two lines either side and its place in both files.
  assert.equal(d, ['@@ -1,5 +1,5 @@', ' line 1', ' line 2', '-line 3', '+three', ' line 4', ' line 5', '@@ -29,2 +29,3 @@', ' line 29', ' line 30', '+last'].join('\n'));
  assert.equal(lineDiff('', 'a\nb\n'), '@@ -0,0 +1,2 @@\n+a\n+b');
  assert.equal(lineDiff('a\r\nb\r\n', 'a\nb\n'), '', 'line endings are not a change');
  // Too much to compare line by line: no diff, and the caller says the file was not shown in full.
  assert.equal(lineDiff(lines(50, { 1: 'x' }), lines(50, { 50: 'y' }), { max: 100 }), null);
});
