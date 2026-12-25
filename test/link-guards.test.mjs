// The guards themselves: text that must not hide a broken link from the checks, or crash them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildGraph } from '../lib/graph.mjs';
import { validatePages } from '../lib/validate.mjs';

const page = (slug, folio, body, extra = {}) => {
  const data = { title: `Page ${slug}`, summary: 'A page that the link guards are tested on.', table: 'desk', folio, updated: '2026-10-28', ...extra };
  return { slug, data, body, offset: 0, source: body };
};

test('a line that starts with a ```code``` span opens no fence, so links after it are still checked', () => {
  const body = '```tmux``` starts it.\n\n## Real heading\n\nSee [[no-such-page]] and [[#real-heading]].\n';
  const graph = buildGraph([page('a', 1, body)]);
  assert.deepEqual(graph.broken.map((b) => `${b.line} ${b.raw}`), ['5 [[no-such-page]]']);
  assert.deepEqual(graph.headings.get('a').map((h) => h.id), ['real-heading']);
});

test('real fences still hide their links, with or without an info string', () => {
  for (const [open, close] of [['```', '```'], ['```js title="x"', '```'], ['````md', '````'], ['~~~ a`b', '~~~']]) {
    assert.deepEqual(buildGraph([page('a', 1, `${open}\n[[no-such-page]]\n${close}\n`)]).broken, [], open);
  }
});

test('aliases that are no list are reported, not thrown on or read letter by letter', async () => {
  for (const aliases of [2026, { a: 1 }, 'tmux', [null]]) {
    const problems = await validatePages({ pages: [page('a', 1, 'See [[t]].\n', { aliases }), page('b', 2, 'Text.\n')] });
    const msgs = (problems.get('a') ?? []).map((p) => p.msg);
    assert.deepEqual(msgs, ['[[t]]: no page named "t"', 'aliases must be a list of names'], JSON.stringify(aliases));
  }
});

test('an excerpt after a line that starts with a ```code``` span is still found', async () => {
  const { findExcerpts } = await import('../lib/follow.mjs');
  const excerpt = '<Excerpt repo="o/r" path="a.txt" from="a" to="b" at="0000000000000000000000000000000000000000" hash="0000000000000000">\n\n```text\na\n```\n\n</Excerpt>';
  assert.equal(findExcerpts(`\`\`\`tmux\`\`\` starts it.\n\n${excerpt}\n`).length, 1);
  // A real fence still hides what looks like an excerpt inside it.
  assert.equal(findExcerpts(`~~~text\n${excerpt}\n~~~\n`).length, 0);
});

test('a fence closes on a CRLF line, so links after it are still checked', () => {
  const body = '```js\r\n[[in-the-fence]]\r\n```\r\n\r\nSee [[no-such-page]].\r\n';
  assert.deepEqual(buildGraph([page('a', 1, body)]).broken.map((b) => `${b.line} ${b.raw}`), ['5 [[no-such-page]]']);
});

test('excerpts are told from fenced text on CRLF lines too', async () => {
  const { findExcerpts } = await import('../lib/follow.mjs');
  // The one in the fence is hidden; the one after it is seen.
  const body = '```text\r\n<Excerpt repo="in/fence">\r\n```\r\n\r\n<Excerpt repo="o/r">\r\n';
  assert.deepEqual(findExcerpts(body).map((e) => e.line), [5]);
  // The same where only the closing line ends in CRLF.
  assert.deepEqual(findExcerpts('```text\na\n```\r\n\n<Excerpt repo="o/r">\n').map((e) => e.line), [5]);
});

test('a longer fence is not closed by a shorter one inside it', async () => {
  const { findExcerpts } = await import('../lib/follow.mjs');
  for (const eol of ['\n', '\r\n']) {
    const body = ['````md', '```', '[[in-the-fence]]', '<Excerpt repo="in/fence">', '````', '', 'See [[no-such-page]].', '<Excerpt repo="o/r">', ''].join(eol);
    assert.deepEqual(buildGraph([page('a', 1, body)]).broken.map((b) => b.raw), ['[[no-such-page]]'], JSON.stringify(eol));
    assert.deepEqual(findExcerpts(body).map((e) => e.line), [8], JSON.stringify(eol));
  }
});

test('headings on CRLF lines are found, so links to them are not reported', () => {
  const body = '## One\r\n\r\nSee [[#one]] and [[#two]].\r\n\r\n### Two ##\r\n';
  const graph = buildGraph([page('a', 1, body), page('b', 2, 'See [[a#one]] and [[a#no-such-heading]].\n')]);
  assert.deepEqual(graph.headings.get('a'), [{ depth: 2, text: 'One', id: 'one' }, { depth: 3, text: 'Two', id: 'two' }]);
  assert.deepEqual(graph.broken.map((b) => b.raw), ['[[a#no-such-heading]]']);
});

test('a code span ends at a blank line on CRLF pages too, so stray backticks hide no links', async () => {
  const { plainText } = await import('../lib/text.mjs');
  for (const eol of ['\n', '\r\n']) {
    const body = ['A stray ` tick.', '', 'See [[gone|the page]].', '', 'Another ` tick.', ''].join(eol);
    assert.deepEqual(buildGraph([page('a', 1, body)]).broken.map((b) => `${b.line} ${b.raw}`), ['3 [[gone|the page]]'], JSON.stringify(eol));
    assert.equal(plainText(body), 'A stray tick. See the page. Another tick.', JSON.stringify(eol));
  }
});
