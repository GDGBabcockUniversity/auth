const { query, transaction } = require("../config/database");

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Games send their own local day key ("YYYY-MM-DD") in meta so a player near
 * midnight isn't bucketed by the server's timezone. Fall back to the server
 * date only when it's missing or malformed.
 */
function resolveDay(meta) {
  const day = meta && typeof meta.day === "string" ? meta.day : null;
  return day && DAY_PATTERN.test(day) ? day : null;
}

/**
 * Longest and current run of consecutive days in an ascending list of
 * "YYYY-MM-DD" strings. Current counts only if the last active day is today
 * or yesterday — a streak that ended a week ago is not a live streak.
 */
function computeStreaks(days) {
  if (days.length === 0) return { current: 0, longest: 0 };

  const dayNumber = (d) => Math.floor(Date.parse(`${d}T00:00:00Z`) / 86400000);
  let longest = 1;
  let run = 1;
  for (let i = 1; i < days.length; i++) {
    run = dayNumber(days[i]) - dayNumber(days[i - 1]) === 1 ? run + 1 : 1;
    if (run > longest) longest = run;
  }

  const today = Math.floor(Date.now() / 86400000);
  const last = dayNumber(days[days.length - 1]);
  const current = today - last <= 1 ? run : 0;

  return { current, longest };
}

/**
 * Radar Model - Database operations for RADAR game scores and reading activity
 */
class RadarModel {
  /**
   * Record one game play. Every play is a new row (history for future
   * leaderboards/analytics) — no dedup/upsert. The per-day roll-up is
   * updated in the same transaction so streaks can never drift from the
   * underlying plays.
   */
  static async recordScore(userId, { game, puzzleId, score, meta }) {
    return transaction(async (client) => {
      const result = await client.query(
        `INSERT INTO radar_game_scores (user_id, game, puzzle_id, score, meta)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [userId, game, puzzleId || null, score, meta ? JSON.stringify(meta) : null]
      );

      const day = resolveDay(meta);
      await client.query(
        `INSERT INTO radar_activity_days (user_id, day, plays)
         VALUES ($1, COALESCE($2::date, CURRENT_DATE), 1)
         ON CONFLICT (user_id, day) DO UPDATE
           SET plays = radar_activity_days.plays + 1`,
        [userId, day]
      );

      return result.rows[0];
    });
  }

  /**
   * Record reading time on an article. One row per (user, slug); repeat
   * reads accumulate seconds rather than overwrite them, and first_read_at
   * is preserved so "when did you start reading us" stays answerable even
   * after a re-read moves read_at.
   */
  static async recordRead(userId, { slug, seconds }) {
    return transaction(async (client) => {
      const result = await client.query(
        `INSERT INTO radar_reads (user_id, slug, seconds, read_at, first_read_at, read_count)
         VALUES ($1, $2, $3, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)
         ON CONFLICT (user_id, slug) DO UPDATE
           SET seconds = radar_reads.seconds + EXCLUDED.seconds,
               read_at = CURRENT_TIMESTAMP,
               read_count = radar_reads.read_count + 1,
               first_read_at = LEAST(
                 COALESCE(radar_reads.first_read_at, EXCLUDED.first_read_at),
                 EXCLUDED.first_read_at
               )
         RETURNING *`,
        [userId, slug, seconds]
      );

      await client.query(
        `INSERT INTO radar_activity_days (user_id, day, reads, seconds)
         VALUES ($1, CURRENT_DATE, 1, $2)
         ON CONFLICT (user_id, day) DO UPDATE
           SET reads = radar_activity_days.reads + 1,
               seconds = radar_activity_days.seconds + EXCLUDED.seconds`,
        [userId, seconds]
      );

      return result.rows[0];
    });
  }

  /**
   * Activity summary for the profile tiles: articles read, total reading
   * minutes, and games played. Deliberately cheap — this runs on every
   * GET /auth/me.
   */
  static async getReadingActivity(userId) {
    const [reads, games] = await Promise.all([
      query(
        `SELECT COUNT(*)::int AS radar_articles_read,
                FLOOR(COALESCE(SUM(seconds), 0) / 60)::int AS radar_reading_minutes
         FROM radar_reads
         WHERE user_id = $1`,
        [userId]
      ),
      query(
        "SELECT COUNT(*)::int AS radar_games_played FROM radar_game_scores WHERE user_id = $1",
        [userId]
      ),
    ]);
    return {
      ...reads.rows[0],
      radar_games_played: games.rows[0].radar_games_played,
    };
  }

  /**
   * The full per-member RADAR picture — what the profile's RADAR section and
   * Wrapped both read. Streaks are derived from radar_activity_days rather
   * than stored, so a backfill of that table retroactively fixes them.
   */
  static async getMemberRadarStats(userId) {
    const [reads, games, perGame, activity, topRead] = await Promise.all([
      query(
        `SELECT COUNT(*)::int AS articles_read,
                COALESCE(SUM(read_count), 0)::int AS read_events,
                COALESCE(SUM(seconds), 0)::int AS reading_seconds,
                FLOOR(COALESCE(SUM(seconds), 0) / 60)::int AS reading_minutes,
                MIN(first_read_at) AS first_read_at,
                MAX(read_at) AS last_read_at
         FROM radar_reads
         WHERE user_id = $1`,
        [userId]
      ),
      query(
        `SELECT COUNT(*)::int AS games_played,
                COUNT(DISTINCT game)::int AS distinct_games,
                COALESCE(MAX(played_at), NULL) AS last_played_at
         FROM radar_game_scores
         WHERE user_id = $1`,
        [userId]
      ),
      query(
        `SELECT game,
                COUNT(*)::int AS plays,
                MAX(score)::int AS best_score
         FROM radar_game_scores
         WHERE user_id = $1
         GROUP BY game
         ORDER BY plays DESC, best_score DESC`,
        [userId]
      ),
      query(
        `SELECT to_char(day, 'YYYY-MM-DD') AS day
         FROM radar_activity_days
         WHERE user_id = $1
         ORDER BY day ASC`,
        [userId]
      ),
      query(
        `SELECT slug, seconds, read_count
         FROM radar_reads
         WHERE user_id = $1
         ORDER BY seconds DESC, read_count DESC
         LIMIT 1`,
        [userId]
      ),
    ]);

    const days = activity.rows.map((r) => r.day);
    const { current, longest } = computeStreaks(days);

    // Busiest calendar month, by number of active days.
    const byMonth = new Map();
    for (const day of days) {
      const month = day.slice(0, 7);
      byMonth.set(month, (byMonth.get(month) || 0) + 1);
    }
    let busiestMonth = null;
    for (const [month, count] of byMonth) {
      if (!busiestMonth || count > busiestMonth.active_days) {
        busiestMonth = { month, active_days: count };
      }
    }

    return {
      ...reads.rows[0],
      ...games.rows[0],
      active_days: days.length,
      current_streak: current,
      longest_streak: longest,
      busiest_month: busiestMonth,
      most_played_game: perGame.rows[0] ? perGame.rows[0].game : null,
      games: perGame.rows,
      most_read: topRead.rows[0] || null,
    };
  }

  /**
   * Writer-side stats: what this member has published on RADAR and how much
   * it was read. Joins through radar_article_authors on the author's platform
   * user id — authors whose Sanity doc has no platformUserId simply have no
   * writer stats.
   */
  static async getWriterStats(userId) {
    const result = await query(
      `WITH mine AS (
         SELECT a.slug, a.title, a.kind, a.published_at
         FROM radar_article_authors a
         WHERE a.author_user_id = $1
       ),
       per_piece AS (
         SELECT m.slug,
                m.title,
                m.published_at,
                COUNT(r.id)::int AS readers,
                COALESCE(SUM(r.seconds), 0)::int AS seconds
         FROM mine m
         LEFT JOIN radar_reads r ON r.slug = m.slug
         GROUP BY m.slug, m.title, m.published_at
       )
       SELECT
         (SELECT COUNT(*)::int FROM mine) AS pieces_published,
         (SELECT COALESCE(SUM(readers), 0)::int FROM per_piece) AS total_readers,
         (SELECT FLOOR(COALESCE(SUM(seconds), 0) / 60)::int FROM per_piece) AS total_read_minutes,
         (SELECT to_jsonb(p) FROM per_piece p ORDER BY p.readers DESC, p.seconds DESC LIMIT 1) AS most_read_piece,
         (SELECT MIN(published_at) FROM mine) AS first_published_at`,
      [userId]
    );
    return result.rows[0];
  }

  /**
   * Chapter-wide totals — the numbers Wrapped's chapter beats quote, and the
   * only RADAR endpoint that isn't member-scoped. No PII: counts only.
   */
  static async getChapterStats() {
    const [totals, topArticles, topGames] = await Promise.all([
      query(
        `SELECT
           (SELECT COUNT(*)::int FROM radar_reads) AS total_reads,
           (SELECT COUNT(DISTINCT slug)::int FROM radar_reads) AS articles_with_reads,
           (SELECT COUNT(DISTINCT user_id)::int FROM radar_reads) AS readers,
           (SELECT FLOOR(COALESCE(SUM(seconds), 0) / 60)::int FROM radar_reads) AS total_reading_minutes,
           (SELECT COUNT(*)::int FROM radar_game_scores) AS total_plays,
           (SELECT COUNT(DISTINCT user_id)::int FROM radar_game_scores) AS players,
           (SELECT COUNT(DISTINCT game)::int FROM radar_game_scores) AS distinct_games`
      ),
      query(
        `SELECT slug, COUNT(*)::int AS readers
         FROM radar_reads
         GROUP BY slug
         ORDER BY readers DESC
         LIMIT 5`
      ),
      query(
        `SELECT game, COUNT(*)::int AS plays, COUNT(DISTINCT user_id)::int AS players
         FROM radar_game_scores
         GROUP BY game
         ORDER BY plays DESC`
      ),
    ]);

    return {
      ...totals.rows[0],
      top_articles: topArticles.rows,
      games: topGames.rows,
    };
  }

  /**
   * Upserts the Sanity article/author linkage. Called by the sync script in
   * the radar repo, which is the only thing that can see Sanity. Idempotent:
   * re-syncing refreshes titles/emails without duplicating rows.
   *
   * @param {Array} rows - { slug, author_name, author_user_id, title, kind, published_at }
   */
  static async syncArticleAuthors(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return 0;

    return transaction(async (client) => {
      let written = 0;
      for (const row of rows) {
        if (!row.slug || !row.author_name) continue;
        await client.query(
          `INSERT INTO radar_article_authors
             (slug, author_name, author_user_id, title, kind, published_at, synced_at)
           VALUES ($1, $2, $3, $4, COALESCE($5, 'article'), $6, CURRENT_TIMESTAMP)
           ON CONFLICT (slug, author_name) DO UPDATE
             SET author_user_id = EXCLUDED.author_user_id,
                 title = EXCLUDED.title,
                 kind = EXCLUDED.kind,
                 published_at = EXCLUDED.published_at,
                 synced_at = CURRENT_TIMESTAMP`,
          [
            row.slug,
            row.author_name,
            row.author_user_id || null,
            row.title || null,
            row.kind || null,
            row.published_at || null,
          ]
        );
        written += 1;
      }
      return written;
    });
  }
}

module.exports = RadarModel;
