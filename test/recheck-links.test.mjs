import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/recheck-links.sh', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'recheck-links-'));
after(() => rmSync(dir, { recursive: true, force: true }));

// A stand-in for lychee: "dead" links always fail, "slow" ones fail on the first recheck only.
writeFileSync(join(dir, 'lychee'), `#!/usr/bin/env bash
while [[ $# -gt 1 ]]; do [[ "$1" == --output ]] && out="$2"; shift; done
tries=$(($(cat "$TRIES" 2>/dev/null || echo 0) + 1)); echo "$tries" > "$TRIES"
: > "$out"; code=0
while read -r url; do
  if [[ "$url" == *dead* || ( "$url" == *slow* && $tries -lt 2 ) ]]; then echo "* [503] <$url> (at 1:1) | Rejected" >> "$out"; code=2; fi
done < "$1"
exit $code
`);
chmodSync(join(dir, 'lychee'), 0o755);

let runs = 0;
function recheck(report, code = '2') {
  const file = join(dir, `report-${++runs}.md`);
  writeFileSync(file, report);
  const { status, stdout, stderr } = spawnSync('bash', [script, file, code], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, TRIES: join(dir, `tries-${runs}`), RECHECK_PAUSES: '0 0' },
  });
  return { status, stdout, stderr };
}

test('links that load on a later try pass', () => {
  const { status, stdout, stderr } = recheck('### Errors in dist/a/index.html\n* [503] <https://ok.test/x> (at 1:2) | r\n* [TIMEOUT] <https://slow.test/> (at 1) | t\n');
  assert.equal(status, 0, stderr);
  assert.match(stdout, /All of them load now/);
});

test('a link that stays dead fails, naming it and every page that links to it', () => {
  const { status, stdout } = recheck('### Errors in dist/a/index.html\n* [404] <https://dead.test/x?a=1&b=2> (at 1:2) | r\n* [503] <https://slow.test/> | r\n### Errors in dist/b/index.html\n* [ERROR] <https://dead.test/x?a=1&b=2> | Error (cached)\n');
  assert.equal(status, 1);
  assert.equal(stdout.split('Still broken')[1], ', with the pages that link to them:\n::error::https://dead.test/x?a=1&b=2\n  dist/a/index.html\n  dist/b/index.html\n');
});

test('a run that went wrong fails rather than passing with nothing to check', () => {
  assert.match(recheck('no links listed\n').stderr, /none could be read/);
  assert.equal(recheck('no links listed\n').status, 1);
  assert.equal(recheck('* [503] <https://ok.test/> | r\n', '1').status, 1);
});
