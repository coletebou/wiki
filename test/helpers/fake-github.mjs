// A GitHub that lives in memory, for the tests of lib/follow-reader.mjs and mcp/follow-ops.mjs: repositories with a
// head and a few commits, each commit a map of path -> text. It answers only the routes the reader asks.
import { createHash } from 'node:crypto';

export const sha = (n) => String(n).repeat(40).slice(0, 40);
const blob = (text) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');
const notFound = () => Object.assign(new Error('GitHub: 404 Not Found'), { status: 404 });

/**
 * @param {Record<string, { private?: boolean, branch?: string, head: string, commits: Record<string, Record<string, string>>, dates?: Record<string, string>, patches?: boolean }>} repos
 *   patches: false leaves the patch out of every compared file, as GitHub does when a comparison is large
 * @returns {{ request: (method: string, route: string) => Promise<any>, calls: string[] }}
 */
export function fakeGitHub(repos) {
  const calls = [];
  async function request(method, route) {
    calls.push(`${method} ${route}`);
    const m = route.match(/^\/repos\/([^/]+\/[^/?]+)(\/[^?]*)?(?:\?(.*))?$/);
    const repo = m && repos[m[1]];
    if (!repo) throw notFound();
    const rest = m[2] ?? '';
    const query = new URLSearchParams(m[3] ?? '');
    if (!rest) return { private: Boolean(repo.private), visibility: repo.private ? 'private' : 'public', default_branch: repo.branch ?? 'master' };
    if (rest.startsWith('/branches/')) return { commit: { sha: repo.head } };
    if (rest.startsWith('/git/trees/')) {
      const files = repo.commits[rest.split('/')[3]];
      if (!files) throw notFound();
      return { truncated: false, tree: Object.entries(files).map(([path, text]) => ({ path, type: 'blob', sha: blob(text) })) };
    }
    if (rest.startsWith('/contents/')) {
      const text = repo.commits[query.get('ref')]?.[decodeURIComponent(rest.slice('/contents/'.length))];
      if (text === undefined) throw notFound();
      return { type: 'file', size: Buffer.byteLength(text), content: Buffer.from(text).toString('base64') };
    }
    if (rest.startsWith('/compare/')) {
      const [from, to] = rest.slice('/compare/'.length).split('...');
      const a = repo.commits[from];
      const b = repo.commits[to];
      if (!a || !b) throw notFound();
      const files = [...new Set([...Object.keys(a), ...Object.keys(b)])]
        .filter((p) => a[p] !== b[p])
        .map((p) => ({ filename: p, status: a[p] === undefined ? 'added' : b[p] === undefined ? 'removed' : 'modified', ...(repo.patches === false ? {} : { patch: `@@ ${p} @@\n-${a[p] ?? ''}\n+${b[p] ?? ''}` }) }));
      return { total_commits: 1, commits: [{ sha: to, commit: { message: 'change the files\n\nbody', committer: { date: '2026-11-01T00:00:00Z' } } }], files };
    }
    if (rest === '/commits') {
      const until = query.get('until');
      const found = Object.entries(repo.dates ?? {}).filter(([, d]) => d <= until).sort(([, a], [, b]) => b.localeCompare(a))[0];
      return found ? [{ sha: found[0] }] : [];
    }
    throw notFound();
  }
  return { request, calls };
}
