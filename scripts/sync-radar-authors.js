#!/usr/bin/env node
// Syncs RADAR's article/author linkage from Sanity into radar_article_authors,
// which is what turns per-article reads into writer-side stats ("your work was
// read N times") on a member's profile.
//
// RADAR's content lives in Sanity and its reads live here keyed by URL path,
// so this table is the join between them. Slugs are stored as the canonical
// READING PATH the tracker sends (/articles/x, /series/y/z, /posts/x) so they
// match radar_reads.slug on equality.
//
// An author is attributed to a platform profile only when their Sanity author
// document carries platformUserId. That field is an opaque UUID rather than an
// email on purpose: RADAR's dataset is served over the public CDN with no
// token, so anything on an author document is world-readable.
//
// Reads Sanity over its public API (no token needed for published content) and
// writes through RadarModel, so it needs no new dependency.
//
// Idempotent: upserts on (slug, author_name). Dry by default.
//
// Usage:
//   DATABASE_URL=<direct url> \
//   NEXT_PUBLIC_SANITY_PROJECT_ID=... NEXT_PUBLIC_SANITY_DATASET=production \
//   node scripts/sync-radar-authors.js [--commit]
require("dotenv").config();
const RadarModel = require("../src/models/radarModel");
const { pool } = require("../src/config/database");

const commit = process.argv.includes("--commit");
const projectId =
  process.env.NEXT_PUBLIC_SANITY_PROJECT_ID || process.env.SANITY_PROJECT_ID;
const dataset =
  process.env.NEXT_PUBLIC_SANITY_DATASET ||
  process.env.SANITY_DATASET ||
  "production";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const QUERY = `{
  "articles": *[_type == "article" && defined(slug.current)]{
    "slug": slug.current, title, publishedAt,
    "authors": authors[]->{ name, platformUserId }
  },
  "episodes": *[_type == "episode" && defined(slug.current)]{
    "slug": slug.current, title, publishedAt,
    "seriesSlug": series->slug.current,
    "authors": [author->{ name, platformUserId }]
  },
  "posts": *[_type == "post" && defined(slug.current)]{
    "slug": slug.current, title, publishedAt,
    "authors": [author->{ name, platformUserId }]
  }
}`;

async function fetchSanity() {
  const url =
    `https://${projectId}.apicdn.sanity.io/v2024-01-01/data/query/${dataset}` +
    `?query=${encodeURIComponent(QUERY)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) {
    throw new Error(`Sanity query failed: ${res.status} ${await res.text()}`);
  }
  const body = await res.json();
  return body.result;
}

/** Flattens one content type into radar_article_authors rows. */
function toRows(items, kind, path) {
  const rows = [];
  for (const item of items || []) {
    const slug = path(item);
    if (!slug) continue;
    for (const author of item.authors || []) {
      if (!author || !author.name) continue;
      const id = author.platformUserId;
      rows.push({
        slug,
        author_name: author.name,
        // A malformed id is dropped rather than sent: the column is a real FK,
        // and a silent chapter-level-only row beats a failed sync.
        author_user_id: id && UUID.test(id) ? id : null,
        title: item.title || null,
        kind,
        published_at: item.publishedAt || null,
      });
    }
  }
  return rows;
}

async function main() {
  if (!projectId) {
    console.error(
      "Missing NEXT_PUBLIC_SANITY_PROJECT_ID (or SANITY_PROJECT_ID)."
    );
    process.exit(1);
  }
  if (!commit) console.log("DRY RUN — no writes. Re-run with --commit.\n");

  const data = await fetchSanity();
  const rows = [
    ...toRows(data.articles, "article", (a) => `/articles/${a.slug}`),
    ...toRows(data.episodes, "episode", (e) =>
      e.seriesSlug ? `/series/${e.seriesSlug}/${e.slug}` : null
    ),
    ...toRows(data.posts, "post", (p) => `/posts/${p.slug}`),
  ];

  const linked = rows.filter((r) => r.author_user_id).length;
  const unlinkedNames = [
    ...new Set(rows.filter((r) => !r.author_user_id).map((r) => r.author_name)),
  ];

  console.log(`${rows.length} byline rows across ${new Set(rows.map((r) => r.slug)).size} pieces`);
  console.log(`${linked} linked to a platform profile`);
  if (unlinkedNames.length > 0) {
    console.log(
      `\nNo platformUserId set (these authors get no writer stats):\n  ` +
        unlinkedNames.join("\n  ")
    );
  }

  if (commit) {
    const written = await RadarModel.syncArticleAuthors(rows);
    console.log(`\nUpserted ${written} rows.`);
  } else {
    console.log("\n(dry run — nothing written)");
  }

  await pool.end();
}

main().catch((err) => {
  console.error("Author sync failed:", err);
  process.exit(1);
});
