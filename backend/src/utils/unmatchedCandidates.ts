import { query, queryOne } from '../db/index.js';
import { visibleCandidateSql } from './roleAccess.js';

// "Unmatched Candidates" — the union of two previously-separate concepts
// (Candidates.tsx used to show these as two different amber banners,
// "Unlinked candidates" and "Unmatched role submissions"; the dashboard KPI
// only ever counted the second half):
//   1. A Job Application Form submission whose typed role text never
//      matched a real role (activity_log's 'Unmatched Role — Manual
//      Reconciliation' event), still unresolved — no application to the
//      suggested role exists yet. By construction (candidateIngest.ts never
//      creates an application on a no-match), every row here also has zero
//      applications at all.
//   2. Any OTHER candidate with zero applications for any reason (manually
//      added with none yet, or an application later removed) who isn't
//      already counted in (1).
// Shared by both candidates.ts's GET /unmatched (the Candidates page panel)
// and dashboard.ts's candidates_unmatched KPI, so the same term never means
// two different counts on two different pages.
// The same normalisation candidateIngest.ts uses to match the submitted role text to a role title.
const norm = (col: string) => `lower(regexp_replace(translate(trim(${col}), '–—', '--'), '\\s+', ' ', 'g'))`;

/**
 * The CTE. `hiddenIdx` is the 1-based position of the bound text[] of restricted role ids the caller may not see (leave it undefined
 * when nothing is hidden: the SQL is then exactly what it was before restricted roles existed). With it:
 *  - the "suggested role" subselects never resolve to a hidden role (they would name its id and title);
 *  - a submission whose text IS a hidden role's title is dropped (it names the role in plain text), and the candidate is kept out of
 *    the plain unlinked list too, so the person who applied there does not surface under another heading;
 *  - a candidate whose every application is on a hidden role is dropped from the submissions half too (an earlier unmatched-role
 *    submission leaves a row there whose suggested role is nulled, and with the later application on the hidden role it would read
 *    as "resolved/removed" and list the person).
 */
function unmatchedCte(hiddenIdx?: number): string {
  const notHidden = (col: string) => hiddenIdx ? `\n           AND COALESCE(${col}::text, '') <> ALL($${hiddenIdx}::text[])` : '';
  const submittedNamesHiddenRole = (detailCol: string) =>
    `EXISTS (SELECT 1 FROM roles hr WHERE hr.id = ANY($${hiddenIdx}::text[]) AND ${norm('hr.title')} = ${norm(detailCol)})`;
  return `
  latest AS (
    SELECT DISTINCT ON (al.candidate_id, al.event_detail)
      al.candidate_id, c.full_name, c.email, al.event_detail AS submitted_text, al.created_at,
      (SELECT r.id FROM roles r
         WHERE ${norm('r.title')}
             = ${norm('al.event_detail')}
           AND r.status NOT IN ('Closed – Filled', 'Closed – Cancelled')${notHidden('r.id')}
         LIMIT 1) AS suggested_role_id,
      (SELECT r.title FROM roles r
         WHERE ${norm('r.title')}
             = ${norm('al.event_detail')}
           AND r.status NOT IN ('Closed – Filled', 'Closed – Cancelled')${notHidden('r.id')}
         LIMIT 1) AS suggested_role_title
    FROM activity_log al
    JOIN candidates c ON c.id = al.candidate_id
    WHERE al.event_type = 'Unmatched Role — Manual Reconciliation'${hiddenIdx ? `\n      AND NOT ${submittedNamesHiddenRole('al.event_detail')}\n      AND ${visibleCandidateSql('c', hiddenIdx)}` : ''}
    ORDER BY al.candidate_id, al.event_detail, al.created_at DESC
  ),
  resolved_removed AS (
    SELECT * FROM latest l
    WHERE NOT EXISTS (
      SELECT 1 FROM applications a2 WHERE a2.candidate_id = l.candidate_id AND a2.role_id = l.suggested_role_id
    )
  ),
  plain_unlinked AS (
    SELECT c.id AS candidate_id, c.full_name, c.email, NULL::text AS submitted_text, c.created_at,
           NULL::text AS suggested_role_id, NULL::text AS suggested_role_title
    FROM candidates c
    WHERE NOT EXISTS (SELECT 1 FROM applications a WHERE a.candidate_id = c.id)
      AND NOT EXISTS (SELECT 1 FROM resolved_removed rr WHERE rr.candidate_id = c.id)${hiddenIdx
        ? `\n      AND NOT EXISTS (SELECT 1 FROM activity_log hl WHERE hl.candidate_id = c.id AND hl.event_type = 'Unmatched Role — Manual Reconciliation' AND ${submittedNamesHiddenRole('hl.event_detail')})`
        : ''}
  ),
  unmatched AS (
    SELECT * FROM resolved_removed
    UNION ALL
    SELECT * FROM plain_unlinked
  )
`;
}

export interface UnmatchedCandidateRow {
  candidate_id:         string;
  full_name:            string;
  email:                string | null;
  submitted_text:       string | null;
  created_at:           string;
  suggested_role_id:    string | null;
  suggested_role_title: string | null;
}

/**
 * `hidden` = req.hiddenRoleIds (restricted roles the caller may not see); default none. A row that would only exist because of a hidden
 * role is dropped, and a suggested role is never a hidden one.
 */
export async function fetchUnmatchedCandidates(
  limit: number, offset: number, hidden: readonly string[] = [],
): Promise<{ rows: UnmatchedCandidateRow[]; total: number }> {
  const [rows, countResult] = await Promise.all([
    query<UnmatchedCandidateRow>(
      `WITH ${unmatchedCte(hidden.length ? 3 : undefined)} SELECT * FROM unmatched ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
      hidden.length ? [limit, offset, [...hidden]] : [limit, offset]
    ),
    queryOne<{ count: string }>(
      `WITH ${unmatchedCte(hidden.length ? 1 : undefined)} SELECT COUNT(*) as count FROM unmatched`,
      hidden.length ? [[...hidden]] : undefined
    ),
  ]);
  return { rows, total: parseInt(countResult?.count || '0') };
}

export async function countUnmatchedCandidates(hidden: readonly string[] = []): Promise<number> {
  const countResult = await queryOne<{ count: string }>(
    `WITH ${unmatchedCte(hidden.length ? 1 : undefined)} SELECT COUNT(*) as count FROM unmatched`,
    hidden.length ? [[...hidden]] : undefined
  );
  return parseInt(countResult?.count || '0');
}
