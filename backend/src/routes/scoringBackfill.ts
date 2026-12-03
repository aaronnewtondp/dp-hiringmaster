import { Router, Request, Response } from 'express';
import { query, queryOne } from '../db/index.js';
import { runResumeIQScoring } from '../services/resumeIQTrigger.js';
import { resolveModel } from '../config/anthropicModel.js';

// POST /api/applications/scoring-backfill — scores applications that were never ResumeIQ-scored (score_avg IS NULL), newest first.
//
// Written for the 2026-11-30 incident (the model id every scoring call used was retired; nothing was scored for days and the only
// trace was a console.error). Protected by the shared ingest secret like portfolio-backfill, and mounted ahead of applicationsRouter
// (server.ts) so its router-wide authenticate and the `/:id` routes can never shadow it.
//
// Each page is a handful of rows scored CONCURRENTLY and AWAITED before the response — never fire-and-forget (Vercel can freeze the
// function once it has answered). A page therefore costs about one scoring (10-40 s with a resume fetch), well inside the 60 s
// limit; `WALL_CLOCK_MS` is the guard for a page that is slower than that: it answers with what it has and reports the rest as not
// scored. Callers loop on `next_offset` (see scripts/backfillResumeScoring.ts) until it is null.
//
// The response and the log carry ids and counts only: never a name, address, resume text or score note.

const router = Router();

export const SCORING_BACKFILL_MAX_LIMIT = 3;
/** Answer before Vercel's 60 s function limit whatever the model is doing. */
export const WALL_CLOCK_MS = 50_000;
/** Mutable only so a test can shorten the wait; nothing else touches it. */
export const timing = { wallClockMs: WALL_CLOCK_MS };

const MAX_STATUSES = 20;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

interface Parsed {
  statuses: string[];
  roleId: string | null;
  since: string | null;
  limit: number;
  offset: number;
  dryRun: boolean;
}

/** Strict: a malformed filter is a 400, never a filter that is silently dropped (that would score every candidate when one role was asked for). */
function parseBody(raw: unknown): Parsed | { error: string } {
  const body = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;

  let statuses = ['Active'];
  if (body.statuses !== undefined) {
    const s = body.statuses;
    if (!Array.isArray(s) || s.length === 0 || s.length > MAX_STATUSES || !s.every(x => typeof x === 'string' && x.trim() !== '' && x.length <= 100)) {
      return { error: `statuses must be a non-empty array of at most ${MAX_STATUSES} non-blank strings` };
    }
    statuses = s.map(x => (x as string).trim());
  }

  let roleId: string | null = null;
  if (body.role_id !== undefined) {
    if (typeof body.role_id !== 'string' || body.role_id.trim() === '' || body.role_id.length > 50) return { error: 'role_id must be a non-blank string' };
    roleId = body.role_id.trim();
  }

  let since: string | null = null;
  if (body.since !== undefined) {
    const v = body.since;
    const ms = typeof v === 'string' && ISO_DATE.test(v.trim()) ? Date.parse(v.trim().replace(' ', 'T')) : NaN;
    if (!Number.isFinite(ms)) return { error: 'since must be an ISO date or date-time (for example 2026-11-28 or 2026-11-28T17:00:00Z)' };
    since = new Date(ms).toISOString();
  }

  let limit = SCORING_BACKFILL_MAX_LIMIT;
  if (body.limit !== undefined) {
    const v = body.limit;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > SCORING_BACKFILL_MAX_LIMIT) return { error: `limit must be a whole number from 1 to ${SCORING_BACKFILL_MAX_LIMIT}` };
    limit = v;
  }

  let offset = 0;
  if (body.offset !== undefined) {
    const v = body.offset;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 1_000_000) return { error: 'offset must be a whole number, 0 or more' };
    offset = v;
  }

  let dryRun = false;
  if (body.dry_run !== undefined) {
    if (typeof body.dry_run !== 'boolean') return { error: 'dry_run must be true or false' };
    dryRun = body.dry_run;
  }

  return { statuses, roleId, since, limit, offset, dryRun };
}

interface RowResult { id: string; scored: boolean; error?: string }

router.post('/scoring-backfill', async (req: Request, res: Response) => {
  const secret = process.env.ROLE_INGEST_SECRET;
  if (!secret || req.headers['x-ingest-secret'] !== secret) { res.status(401).json({ error: 'Unauthorized' }); return; }

  const parsed = parseBody(req.body);
  if ('error' in parsed) { res.status(400).json({ error: parsed.error }); return; }
  const { statuses, roleId, since, limit, offset, dryRun } = parsed;

  const WHERE = `score_avg IS NULL AND status = ANY($1::text[])
       AND ($2::text IS NULL OR role_id = $2::text)
       AND ($3::timestamptz IS NULL OR application_date >= $3::timestamptz)`;

  // Newest first: the people who applied most recently are the ones HR is waiting on.
  const rows = await query<{ id: string }>(
    `SELECT id FROM applications
     WHERE ${WHERE}
     ORDER BY application_date DESC, id
     LIMIT $4 OFFSET $5`,
    [statuses, roleId, since, limit, offset],
  );
  const total = await queryOne<{ n: string }>(`SELECT count(*) AS n FROM applications WHERE ${WHERE}`, [statuses, roleId, since]);
  const eligibleTotal = parseInt(total?.n || '0', 10);

  const results: RowResult[] = [];
  if (!dryRun && rows.length) {
    // All of the page at once, awaited. Each scoring settles on its own (a rejection or a {scored:false} is that row's result only).
    const settle = (row: { id: string }): Promise<RowResult> =>
      runResumeIQScoring(row.id).then(
        (r): RowResult => (r.scored ? { id: row.id, scored: true } : { id: row.id, scored: false, error: r.error ?? 'Not scored' }),
        (err): RowResult => {
          console.error('[scoring-backfill] scoring threw for', row.id, err);
          return { id: row.id, scored: false, error: 'Unexpected error while scoring' };   // never the raw message: it can carry data
        },
      );
    const done = new Map<string, RowResult>();
    const tracked = rows.map(row => settle(row).then(r => { done.set(row.id, r); }));
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, timing.wallClockMs); });
    await Promise.race([Promise.all(tracked), timeout]);
    clearTimeout(timer);
    for (const row of rows) {
      results.push(done.get(row.id) ?? { id: row.id, scored: false, error: 'Still running when the page timed out; it may finish on its own, re-run the backfill to check' });
    }
  }

  const scored = results.filter(r => r.scored).length;
  const failed = results.length - scored;
  // The eligible set (score_avg IS NULL) shrinks as rows are scored, so the next page starts at the same offset — EXCEPT for rows that
  // stayed unscored (failed, or still running): those are stepped over, or a caller looping on next_offset would fetch the same
  // failing rows forever. A dry run changes nothing, so every row "stays" and the loop walks the whole list.
  const stayed = dryRun ? rows.length : failed;
  res.json({
    eligible_total: eligibleTotal,
    processed: results.length,
    scored,
    failed,
    results,
    next_offset: rows.length === limit ? offset + stayed : null,
    model: resolveModel(),
    dry_run: dryRun,
  });
});

export default router;
