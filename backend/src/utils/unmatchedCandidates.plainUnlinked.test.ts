import { describe, it, expect, vi, beforeEach } from 'vitest';

// The "plain unlinked" half of the Unmatched Candidates CTE lists a candidate with no application at all. A person who applied through the
// form to a RESTRICTED role's title has no application (candidateIngest never creates one on a no-match) and their submission row is dropped
// from the submissions half; without this clause they would reappear here as an ordinary unlinked candidate, naming nobody but still
// proving that someone applied. Found by mutation: removing the clause failed no test.
const query = vi.fn();
const queryOne = vi.fn();
vi.mock('../db/index.js', () => ({ query: (...a: unknown[]) => query(...a), queryOne: (...a: unknown[]) => queryOne(...a) }));

import { fetchUnmatchedCandidates, countUnmatchedCandidates } from './unmatchedCandidates.js';

const norm = (s: string) => s.replace(/\s+/g, ' ');
const CLAUSE = (p: number) =>
  `AND NOT EXISTS (SELECT 1 FROM activity_log hl WHERE hl.candidate_id = c.id AND hl.event_type = 'Unmatched Role — Manual Reconciliation' AND EXISTS (SELECT 1 FROM roles hr WHERE hr.id = ANY($${p}::text[])`;

beforeEach(() => { query.mockReset().mockResolvedValue([]); queryOne.mockReset().mockResolvedValue({ count: '0' }); });

describe('unmatched candidates: the plain-unlinked half leaves out someone who applied to a hidden role', () => {
  it('the list (parameter 3) and its count (parameter 1) both carry the clause', async () => {
    await fetchUnmatchedCandidates(10, 0, ['R0023']);
    expect(norm(String(query.mock.calls[0][0]))).toContain(CLAUSE(3));
    expect(norm(String(queryOne.mock.calls[0][0]))).toContain(CLAUSE(1));
  });
  it('the dashboard KPI count carries it too', async () => {
    await countUnmatchedCandidates(['R0023']);
    expect(norm(String(queryOne.mock.calls[0][0]))).toContain(CLAUSE(1));
  });
  it('with nothing hidden the clause is absent (the SQL is what it was before restricted roles)', async () => {
    await fetchUnmatchedCandidates(10, 0);
    expect(String(query.mock.calls[0][0])).not.toContain('hl.candidate_id');
  });
});
