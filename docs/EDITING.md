# Editing the wiki

How a page is written, for people and for agents. Agents get this text from the MCP server's `editing_guide` tool.
`npm run check:content` and every pull request check what a program can: frontmatter, MDX, components, price ids, wiki
links and the patterns of the public-safety rules. The MCP server checks a proposed edit the same way before it opens
anything. The rest is up to the writer: no check judges voice or whether a claim is true.

## A page

One page is one file, `content/<slug>.mdx`, where the slug is lowercase words joined by hyphens (`git-worktrees`).
It starts with frontmatter:

```yaml
---
title: Git Worktrees               # plain text, at most 80 characters; quote it if it contains a colon
summary: >-                        # one or two sentences, at most 240 characters: hover previews, search, catalogue
  Several branches of one repository checked out side by side, each in its own folder.
table: workshop                    # desk shell automata workshop works observatory atelier mint ledger library
folio: 41                          # a whole number no other page uses; a new page takes the next free one
aliases: [worktree, git worktree]  # optional: other names a [[link]] may use
updated: 2026-10-28                # the day of the last real change
sources:                           # optional: public references, official documentation first
  - title: git-worktree(1)
    url: https://git-scm.com/docs/git-worktree
follows:                           # optional: the files this page was written from; see "Following sources"
  - repo: coletebou/dx
    paths: [docs/workflow/parallel.md, scripts/wt-helper]
    at: 0e72bfd8fe99551d6aa5458973256a16bf6eb181
---
```

The body is MDX: Markdown that can hold a few components.

- No `#` heading: the title comes from the frontmatter. Open with a short paragraph that says what the thing is and why
  it matters; its first words become the page's incipit in the catalogue. Then `##` sections and `###` below them.
- That opening paragraph does three more jobs, so write it as plain prose. Its first letter is drawn as the page's
  illuminated initial (a page that opens on code, a wiki link or a component gets none). Its first three words are the
  catchword at the foot of the page before it. And the `##` and `###` headings are where a reader's ribbon is laid, so
  give a long page headings worth returning to.
- **Wiki links:** `[[slug]]`, `[[slug|label]]`, `[[slug#section-id|label]]`. A target may be a slug, a title or an
  alias. Inside a table cell escape the pipe, `[[slug\|label]]`, or the cell ends inside the link. Keep each link on
  one line: a label that wraps onto the next line is not a link. The label is plain words: no code, emphasis, HTML,
  comments or bare web addresses, which would split it. Literal double brackets belong in code (escaping them does not
  work: `\[\[` still renders as a link). The checks and the build refuse each of these. A link to a page that does not
  exist fails the build, so add the page in the same change or leave the link out. Section ids are the heading text
  lowercased, spaces to hyphens, punctuation dropped (`## The \`tm\` picker` is `#the-tm-picker`).
- Link the first mention of anything that has a page. Ordinary Markdown links for the rest of the web, official
  documentation first.
- No `import` or `export` lines and no HTML comments (`<!-- -->` is invalid MDX; write `{/* ... */}`). A bare `{` or
  `<` in running text starts JSX: put it in backticks or write `&lt;`.
- Keys: `<kbd>Ctrl</kbd>+<kbd>b</kbd>`. Code: fenced blocks with a language.

## Components

| Component | Use |
|---|---|
| `<ColesTake>...</ColesTake>` | Cole's own opinion, set apart. Markdown inside; leave a blank line after the opening tag and before the closing one. Only opinions Cole actually holds. |
| `<Price id="vercel-pro" />` | Any price. It prints the amount, the date it was read and a link to the vendor's page, from `src/data/prices.json`. Never type a price as plain text. A new price is a new entry in that file, read on the vendor's own page. |
| `<Diagram name="..." />` | One of the interactive studies: `tmux-keymap`, `agent-fleet` (with `scene="hooks"`, `messaging`, `handoff`, `parking` or `brain`), `worktree-fanout`, `observability`, `cloudflare-front-door`, `cost-calculator`. |
| `<Excerpt ...>` | A slice of a file in one of Cole's public repositories, quoted word for word and kept in step with it. See "Following sources". |

## Following sources

A page can follow the files it was written from. When one of them changes, the page is known to be behind, and it is
brought back in step: quoted text is rewritten word for word, and an agent revises the prose from the difference. Only
files in Cole's own public repositories can be followed (the list is `FOLLOW_REPOS` in `lib/follow.mjs`), and a
repository is read only while it is public.

**`follows` in the frontmatter** names the files a page was written from. `paths` may use `*` within a name and `**`
for any number of folders. `at` is the commit of that repository the page was last in step with: never write it by
hand. `link_source` reads the files and records it.

When a followed file changes, the page is *behind*. An agent asks for the difference (`adaptation_brief`), changes
only what the difference makes untrue, and proposes the result (`propose_adaptation`). If nothing in the difference
bears on what the page says, it says so, and only `at` moves. An adaptation never changes a `<ColesTake>`, an
`<Excerpt>`, a `<Price />` or a `<Diagram />`. Two kinds are opened for review instead of merging themselves: one that
rewrites a large part of a page (the words removed and added come to more than 30% of the old and new text's words
taken together, and to more than 40), and one where a changed file was too large to show the agent in full (the brief
marks that file `incomplete`, and the pull request names it).

**`<Excerpt>`** quotes a slice of one file, word for word, and is kept in step with it:

````mdx
<Excerpt repo="coletebou/dx" path="base/tmux.conf" from="# Extended keyboard protocol" to="# OSC 8 hyperlinks" at="0e72bfd8fe99551d6aa5458973256a16bf6eb181" hash="07ec01035902fe4f">

```tmux
set -s extended-keys on
```

</Excerpt>
````

- Get the block from `read_source` and paste it in; never type `at` or `hash`.
- `from` is text found in exactly one line of the file: the slice starts at that line. `to` is text of a later line:
  the slice stops before it. Leave both out to quote a whole short file. An excerpt holds at most 120 lines.
- The form is fixed, so the block can be found and rewritten: the opening tag on one line at the start of a line, a
  blank line, one fenced code block, a blank line, the closing tag.
- `sync_sources` rewrites the block when the file changes. If you edit the block by hand it no longer matches its
  `hash` and is *held*: the sync leaves it alone until someone settles it with `resolve_source`, which takes the
  source's text, keeps the page's, or unlinks it into an ordinary code block.

`source_status` (or `node scripts/follow.mjs status`) says where every following page stands: in step, behind, held,
or broken (a followed file or an anchor is gone).

## Voice

Practical and specific: what the thing is, why it matters, how it works, how to set it up, the gotchas, and how it
connects to the rest of the setup, with Cole's real setup as the worked example. Plain American English, short
paragraphs, no marketing tone, no filler. Define jargon on first use or link the page that does. Write around pronouns
for Cole ("Cole", "Cole's", "you"). Verify claims about other people's products on their official pages, and never
present a guess as a fact.

## The public-safety rules

The wiki and its repository are public, and agent edits merge automatically, so these are hard rules. The
`public-safety` check looks for what a pattern or the deny-list can recognize in every text file (except the lockfiles
and the deny-list itself), in the built site, and in pull request titles, descriptions and commit messages. It does not
catch everything, so a pass does not prove a page is safe.

- No secrets of any kind: tokens, keys, passwords, private keys, wallet keys or seed phrases, connection strings.
- No contact details or identifiers: phone numbers, email addresses (except `example.com` ones), account, project or
  zone ids, wallet addresses, home directories with a user name in them.
- Nothing that locates a machine: host names, IP addresses, private network names or addresses. Describe servers by
  what they are used for, never by which machine does what or how many there are.
- Nothing about anyone's employer or its systems, and no customer, tenant or other people's personal data.
- When in doubt, leave it out.

A phrase-level deny-list is kept as salted hashes in `safety/denylist.json`; `node scripts/denylist.mjs test "text"`
says whether a text would trip it, without saying which phrase.

## How a change lands

Every change is a pull request to `master` and runs four checks: **build** (the site builds and every page passes the
rules above), **links** (every internal link and section anchor resolves), **gitleaks** (no credentials) and
**public-safety**. A pull request labelled `agent-edit`, opened by the repository owner's account from a branch of this
repository, not a draft, that changes only `content/*.mdx`, is squash-merged automatically when the four checks pass,
and the site redeploys. Every other pull request waits for review.
