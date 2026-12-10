// Runs the backend's role-screening service (and the portfolio fold) in a child process under tsx, for tests/db/19-role-screening.spec.ts.
// Playwright's own TypeScript loader cannot resolve the backend's ".js" import specifiers, tsx can. LOCAL TEST HELPER ONLY: it writes to
// whatever DATABASE_URL the caller sets (the spec sets the disposable stack's Postgres) and calls the Anthropic SDK at ANTHROPIC_BASE_URL (the spec's
// fake model server). Input: one JSON object on stdin {op, ...}. Output: a final line "RESULT:<json>".
//   op 'run'       {applicationId, resumeText?, screeningAnswers?}  -> runRoleScreening summary
//   op 'rerun'     {applicationId, hiddenRoleIds?}                  -> rerunRoleScreening outcome
//   op 'portfolio' {applicationId, score}                           -> applyPortfolioOutcome result

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const root = new URL('../../backend/src/', import.meta.url);
const run = await import(new URL('services/roleScreening/run.ts', root).href);
const db = await import(new URL('db/index.ts', root).href);
let out;
if (input.op === 'run') {
  const application = await db.queryOne('SELECT * FROM applications WHERE id=$1', [input.applicationId]);
  const role = await db.queryOne('SELECT * FROM roles WHERE id=$1', [application.role_id]);
  const candidate = await db.queryOne('SELECT * FROM candidates WHERE id=$1', [application.candidate_id]);
  if (input.screeningAnswers) application.screening_answers = input.screeningAnswers;
  const resumeText = input.resumeText ?? null;
  out = await run.runRoleScreening({ application, role, candidate, resumeText, resumeRead: resumeText != null });
} else if (input.op === 'rerun') {
  out = await run.rerunRoleScreening(input.applicationId, { hiddenRoleIds: input.hiddenRoleIds ?? [] });
} else if (input.op === 'portfolio') {
  const scoring = await import(new URL('services/portfolio/scoring.ts', root).href);
  out = await scoring.applyPortfolioOutcome(input.applicationId, { status: 'completed', score: input.score, note: 'n', redFlags: [] });
} else throw new Error(`unknown op ${input.op}`);
process.stdout.write(`\nRESULT:${JSON.stringify(out)}\n`);
process.exit(0);
