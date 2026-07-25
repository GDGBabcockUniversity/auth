#!/usr/bin/env node
// Backfills radar_activity_days (and recovers missing radar_reads rows) from
// every durable source that predates the stats work.
//
// Why this is needed: radar_activity_days is new, so streaks, "busiest month",
// and any year-windowed Wrapped number would otherwise start from zero. Game
// history survives in full (radar_game_scores has a row per play with
// played_at), so most of this is recomputation rather than guesswork.
//
// Sources, in order of trustworthiness:
//   1. radar_game_scores           — exact per-play history, dated. Authoritative.
//   2. radar_reads                 — one row per (user, slug); its date is the
//                                    FIRST read where known, else the last touch.
//   3. Upstash dated leaderboards  — radar:lb:<game>:YYYY-MM-DD zsets, which
//                                    catch plays that reached Redis but never
//                                    made it to Postgres (e.g. auth outage).
//   4. Upstash radar:reads:<id>    — a set of slugs per member, which recovers
//                                    reads Postgres never saw at all.
//
// What it CANNOT recover, and why:
//   - True per-read dates before this shipped. radar_reads.read_at was
//     overwritten on every re-read, so repeat readers collapse to one date and
//     an article's whole accumulated reading time lands on a single day.
//   - Anonymous activity. RADAR only ever wrote member-keyed aggregates; the
//     anon id was plumbed through but never persisted.
//   - localStorage streaks and guess distributions. Never uploaded.
//   - Anything dropped while a session was expired (the daily sign-out bug).
//     Neither sink saw those events.
//
// Idempotent: every write is either recomputed from source or monotonic, so
// re-running changes nothing. Dry by default.
//
// Usage:
//   DATABASE_URL=<direct url> node scripts/backfill-radar-stats.js
//   DATABASE_URL=<direct url> node scripts/backfill-radar-stats.js --commit
//
// Optional (enables sources 3 and 4 and the chapter read totals):
//   UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN
require("dotenv").config();
const { pool } = require("../src/config/database");

const commit = process.argv.includes("--commit");
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const DATED_KEY = /^radar:lb:(.+):(\d{4}-\d{2}-\d{2})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One Upstash REST command, e.g. redis(["SCAN", "0", "MATCH", "radar:*"]). */
async function redis(command) {
  const res = await fetch(REDIS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Upstash ${command[0]} failed: ${res.status}`);
  const body = await res.json();
  return body.result;
}

/** Full SCAN across the keyspace for one pattern. */
async function scanAll(match) {
  const keys = [];
  let cursor = "0";
  do {
    const [next, batch] = await redis([
      "SCAN",
      cursor,
      "MATCH",
      match,
      "COUNT",
      "500",
    ]);
    keys.push(...batch);
    cursor = next;
  } while (cursor !== "0");
  return keys;
}

async function main() {
  if (!commit) {
    console.log("DRY RUN — no writes. Re-run with --commit to apply.\n");
  }
  const client = await pool.connect();
  const summary = {};

  try {
    await client.query("BEGIN");

    // ── 1. Plays, recomputed from the authoritative play history ───────────
    // Games send their own local day key in meta; fall back to the row's
    // played_at date. Assignment (not GREATEST) because this source is exact
    // and complete — recomputing it fully is what makes re-runs no-ops.
    const plays = await client.query(`
      INSERT INTO radar_activity_days (user_id, day, plays)
      SELECT user_id,
             CASE
               WHEN meta->>'day' ~ '^\\d{4}-\\d{2}-\\d{2}$'
                 THEN (meta->>'day')::date
               ELSE played_at::date
             END AS day,
             COUNT(*)::int
      FROM radar_game_scores
      GROUP BY 1, 2
      ON CONFLICT (user_id, day) DO UPDATE
        SET plays = EXCLUDED.plays
      RETURNING 1
    `);
    summary.play_days = plays.rowCount;

    // ── 2. Reads, from whatever date radar_reads still carries ─────────────
    // Restricted to days before today so a re-run can't stomp on the live
    // counters the app is maintaining right now, and GREATEST so it can only
    // ever add — this source undercounts (repeat reads collapsed into one row,
    // and an article's whole reading time lands on its first-read day).
    const reads = await client.query(`
      INSERT INTO radar_activity_days (user_id, day, reads, seconds)
      SELECT user_id,
             COALESCE(first_read_at, read_at)::date AS day,
             COUNT(*)::int,
             COALESCE(SUM(seconds), 0)::int
      FROM radar_reads
      WHERE COALESCE(first_read_at, read_at) IS NOT NULL
        AND COALESCE(first_read_at, read_at)::date < CURRENT_DATE
      GROUP BY 1, 2
      ON CONFLICT (user_id, day) DO UPDATE
        SET reads = GREATEST(radar_activity_days.reads, EXCLUDED.reads),
            seconds = GREATEST(radar_activity_days.seconds, EXCLUDED.seconds)
      RETURNING 1
    `);
    summary.read_days = reads.rowCount;

    // ── 3 & 4. Redis reconciliation (optional) ─────────────────────────────
    if (REDIS_URL && REDIS_TOKEN) {
      // Dated leaderboards: each zset is (member -> best score) for one day,
      // so membership proves that member played that day even when the play
      // never reached Postgres.
      const lbKeys = (await scanAll("radar:lb:*")).filter((k) =>
        DATED_KEY.test(k)
      );
      let recoveredPlayDays = 0;
      for (const key of lbKeys) {
        const day = key.match(DATED_KEY)[2];
        const members = await redis(["ZRANGE", key, "0", "-1"]);
        for (const member of members) {
          if (!UUID.test(member)) continue;
          const res = await client.query(
            `INSERT INTO radar_activity_days (user_id, day, plays)
             SELECT $1::uuid, $2::date, 1
             WHERE EXISTS (SELECT 1 FROM users WHERE id = $1::uuid)
             ON CONFLICT (user_id, day) DO UPDATE
               SET plays = GREATEST(radar_activity_days.plays, 1)`,
            [member, day]
          );
          recoveredPlayDays += res.rowCount;
        }
      }
      summary.redis_leaderboard_keys = lbKeys.length;
      summary.redis_recovered_play_days = recoveredPlayDays;

      // Per-member read sets: recovers articles Postgres never recorded. The
      // per-slug seconds are unrecoverable (Redis only kept a lifetime total),
      // and so is the date — both stay NULL rather than being invented, which
      // also keeps these rows out of the day roll-up above.
      const readKeys = await scanAll("radar:reads:*");
      let recoveredReads = 0;
      for (const key of readKeys) {
        const member = key.slice("radar:reads:".length);
        if (!UUID.test(member)) continue;
        const slugs = await redis(["SMEMBERS", key]);
        for (const slug of slugs) {
          const res = await client.query(
            `INSERT INTO radar_reads (user_id, slug, seconds, read_at, first_read_at, read_count)
             SELECT $1::uuid, $2, 0, NULL, NULL, 1
             WHERE EXISTS (SELECT 1 FROM users WHERE id = $1::uuid)
             ON CONFLICT (user_id, slug) DO NOTHING`,
            [member, slug]
          );
          recoveredReads += res.rowCount;
        }
      }
      summary.redis_read_sets = readKeys.length;
      summary.redis_recovered_reads = recoveredReads;

      // Chapter-level anonymous view totals — the number Wrapped's chapter
      // beat quotes. Not per-member and never was.
      const viewKeys = await scanAll("views:*");
      let totalViews = 0;
      const perSlug = [];
      for (const key of viewKeys) {
        const value = Number(await redis(["GET", key])) || 0;
        totalViews += value;
        perSlug.push({ slug: key.slice("views:".length), views: value });
      }
      perSlug.sort((a, b) => b.views - a.views);
      summary.chapter_total_views = totalViews;
      summary.chapter_top_viewed = perSlug.slice(0, 5);
    } else {
      console.log(
        "UPSTASH_REDIS_REST_URL/TOKEN not set — skipping Redis recovery.\n" +
          "Postgres-derived backfill still ran; re-run with them set to also\n" +
          "recover activity that only ever reached Redis.\n"
      );
    }

    if (commit) {
      await client.query("COMMIT");
    } else {
      await client.query("ROLLBACK");
    }

    // Chapter totals for Wrapped's PRODUCT_SAGA.radar — printed rather than
    // written, matching how that content is maintained today.
    const chapter = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM radar_reads) AS member_reads,
        (SELECT COUNT(DISTINCT user_id)::int FROM radar_reads) AS readers,
        (SELECT COUNT(*)::int FROM radar_game_scores) AS plays,
        (SELECT COUNT(DISTINCT game)::int FROM radar_game_scores) AS games,
        (SELECT COUNT(DISTINCT user_id)::int FROM radar_activity_days) AS active_members
    `);

    console.log("Backfill summary:");
    console.dir({ ...summary, chapter: chapter.rows[0] }, { depth: 4 });
    if (!commit) console.log("\n(rolled back — this was a dry run)");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Backfill failed:", err);
  process.exit(1);
});
