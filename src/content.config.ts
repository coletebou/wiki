import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';
import { FOLLOW_REPOS, MAX_FOLLOWS, MAX_PATHS, SHA, pathProblem } from '../lib/follow.mjs';
import { SUMMARY_MAX, TABLES, TITLE_MAX } from '../lib/schema.mjs';

const tableIds = TABLES.map((t) => t.id) as [string, ...string[]];

// Mirrors lib/schema.mjs validateFrontmatter, which the content checks and the MCP server use.
const pages = defineCollection({
  loader: glob({ pattern: '*.mdx', base: './content' }),
  schema: z
    .object({
      title: z.string().min(1).max(TITLE_MAX),
      summary: z.string().min(20).max(SUMMARY_MAX),
      table: z.enum(tableIds),
      folio: z.number().int().min(1),
      aliases: z.array(z.string().min(1)).default([]),
      updated: z.coerce.date(),
      sources: z.array(z.object({ title: z.string().min(1), url: z.string().url().startsWith('https://') })).default([]),
      // Files in Cole's public repositories this page was written from; the rules are lib/follow.mjs validateFollows.
      follows: z
        .array(z.object({ repo: z.enum(FOLLOW_REPOS as [string, ...string[]]), paths: z.array(z.string().refine((p) => !pathProblem(p, { glob: true }))).min(1).max(MAX_PATHS), at: z.string().regex(SHA) }).strict())
        .max(MAX_FOLLOWS)
        .default([]),
    })
    .strict(),
});

export const collections = { pages };
