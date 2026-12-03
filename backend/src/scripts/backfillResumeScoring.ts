// Re-runnable: ResumeIQ-score every application that never got a score (applications.score_avg IS NULL), newest first. Calls the
// deployed API's secret-protected batch route (POST /api/applications/scoring-backfill) in pages of at most 3 — each page scores its
// rows concurrently and waits for them, so a call stays inside the 60 s function limit — and keeps going until the route reports
// there is nothing left.
//
//   HMS_API_URL=https://<your-backend>.vercel.app ROLE_INGEST_SECRET=... \
//     npx tsx src/scripts/backfillResumeScoring.ts [--since 2026-11-28] [--role R007] [--statuses Active,"Hold for Future"] [--limit 3] [--dry-run]
//
// Start with --dry-run: it prints how many applications are unscored and changes nothing. Then score ONE real row first
// (--limit 1 --role <id>) and look at it before the full run: a new model may answer in a shape the prompt does not expect. (A reply that is not a usable
// scoring result is never saved — the row stays unscored and is reported as NOT scored — so a bad format shows up as failures, not as zero scores.)
//
// Output is counts and application ids only. The script STOPS (exit 1) when a whole page fails to score: that is what a retired or
// misconfigured model looks like, and looping on it would only hammer the API and the model for nothing. Fix the cause (see CLAUDE.md,
// "Anthropic model"), then re-run: applications already scored are skipped, so it is safe to run again and again.
//
// A row that could not be scored in this run is stepped over (the route's next_offset), so a run can finish with some left; re-running
// picks those up again.

// (a module, so its helpers do not clash with those of the other backfill script, which is a global script)
export {};

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback;
}
const has = (name: string) => process.argv.includes(`--${name}`);

interface PageBody {
  eligible_total: number; processed: number; scored: number; failed: number; next_offset: number | null; model: string; dry_run: boolean;
  results: Array<{ id: string; scored: boolean; error?: string }>;
}

async function main() {
  const base = (process.env.HMS_API_URL || '').replace(/\/$/, '');
  const secret = process.env.ROLE_INGEST_SECRET;
  if (!base || !secret) {
    console.error('Usage: HMS_API_URL=<backend url> ROLE_INGEST_SECRET=<secret> npx tsx src/scripts/backfillResumeScoring.ts [--since 2026-11-28] [--role R007] [--statuses Active] [--limit 3] [--dry-run]');
    process.exit(1);
  }
  const since = arg('since');
  const roleId = arg('role');
  const statuses = (arg('statuses', 'Active') as string).split(',').map(s => s.trim()).filter(Boolean);
  const limitArg = arg('limit', '3') as string;
  const limit = Number(limitArg);
  if (!Number.isInteger(limit) || limit < 1 || limit > 3) { console.error(`--limit must be a whole number from 1 to 3 (got "${limitArg}")`); process.exit(1); }
  const dryRun = has('dry-run');

  let offset = 0, scored = 0, failed = 0, pages = 0, stillRunning = 0;
  const startedAt = new Date().toISOString();
  for (;;) {
    const res = await fetch(`${base}/api/applications/scoring-backfill`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ingest-secret': secret },
      body: JSON.stringify({ statuses, limit, offset, dry_run: dryRun, ...(since ? { since } : {}), ...(roleId ? { role_id: roleId } : {}) }),
    });
    if (!res.ok) { console.error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`); process.exit(1); }
    const body = await res.json() as PageBody;
    pages++;
    if (pages === 1) {
      console.log(`${body.eligible_total} unscored application(s) (${statuses.join(', ')}${roleId ? `, role ${roleId}` : ''}${since ? `, applied since ${since}` : ''}); model: ${body.model}${dryRun ? ' — DRY RUN, nothing will be scored' : ''}`);
      if (dryRun) break;
    }
    for (const r of body.results) console.log(`  ${r.id}: ${r.scored ? 'scored' : `NOT scored — ${r.error ?? 'unknown'}`}`);
    stillRunning += body.results.filter(r => (r.error ?? '').startsWith('Still running')).length;
    scored += body.scored;
    failed += body.failed;
    // A whole page that failed is the retired-model situation (or a missing key): stop instead of hammering the API.
    if (body.processed > 0 && body.scored === 0) {
      console.error(`\nStopped: all ${body.processed} application(s) of this page failed to score. Nothing is wrong with these rows in particular: check the backend log for "[ResumeIQ] Scoring failed" (an Anthropic 404 means the model id was retired; 400 about "temperature" means a model that no longer accepts it), fix it, and run this again.`);
      console.error(`So far: scored ${scored}, failed ${failed}.`);
      process.exit(1);
    }
    if (body.next_offset == null) break;
    offset = body.next_offset;
    await new Promise(r => setTimeout(r, 500));
  }
  if (dryRun) { console.log('Dry run finished.'); return; }
  console.log(`\nDone. scored: ${scored}, could not be scored this run: ${failed}${failed ? ' — run the script again to retry those' : ''}`);
  if (stillRunning) {
    console.warn(`\nWARNING: ${stillRunning} scoring(s) were still running when their page answered. They continue on the server unawaited and may not have finished writing everything (the activity row, and for R007/R019 the queued portfolio review).`);
    console.warn('Check afterwards: re-run this script (it only picks up rows still unscored), and for R007 and R019 run backfillPortfolioReviews.ts (portfolio-backfill) for the role: it queues scored applications whose portfolio review never started.');
  }
  console.log(`\nCheck for zero scores written during this run (expected 0 rows):\n  SELECT count(*) FROM applications WHERE score_avg = 0 AND score_computed_at >= '${startedAt}';`);
  if (failed) process.exitCode = 2;
}
main().catch(e => { console.error(e); process.exit(1); });
