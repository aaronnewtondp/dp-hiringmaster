import { describe, it, expect, vi, beforeEach } from 'vitest';

// Restricted roles in the Unmatched Candidates CTE: a candidate whose every application is on a hidden role must not surface through
// the "submitted role text" half either (the earlier unmatched-role submission row survives with its suggested role nulled, and the
// later application on the hidden role makes it read as resolved/removed).
const query = vi.fn();
const queryOne = vi.fn();
vi.mock('../db/index.js', () => ({ query: (...a: unknown[]) => query(...a), queryOne: (...a: unknown[]) => queryOne(...a) }));

import { fetchUnmatchedCandidates, countUnmatchedCandidates } from './unmatchedCandidates.js';

const norm = (s: string) => s.replace(/\s+/g, ' ');

beforeEach(() => { query.mockReset().mockResolvedValue([]); queryOne.mockReset().mockResolvedValue({ count: '0' }); });

describe('unmatched candidates with hidden roles', () => {
  it('the submissions half keeps only candidates visible to the caller (list, parameter 3)', async () => {
    await fetchUnmatchedCandidates(10, 0, ['R0023']);
    const sql = norm(String(query.mock.calls[0][0]));
    expect(sql).toContain('AND (NOT EXISTS (SELECT 1 FROM applications ax WHERE ax.candidate_id = c.id) OR EXISTS (SELECT 1 FROM applications ax WHERE ax.candidate_id = c.id AND COALESCE(ax.role_id, \'\') <> ALL($3::text[])))');
    expect(query.mock.calls[0][1]).toEqual([10, 0, ['R0023']]);
  });
  it('the count and the dashboard KPI use the same predicate (parameter 1)', async () => {
    await fetchUnmatchedCandidates(10, 0, ['R0023']);
    expect(norm(String(queryOne.mock.calls[0][0]))).toContain('ax.candidate_id = c.id AND COALESCE(ax.role_id, \'\') <> ALL($1::text[])');
    queryOne.mockClear();
    await countUnmatchedCandidates(['R0023']);
    expect(norm(String(queryOne.mock.calls[0][0]))).toContain('COALESCE(ax.role_id, \'\') <> ALL($1::text[])');
    expect(queryOne.mock.calls[0][1]).toEqual([['R0023']]);
  });
  it('with nothing hidden the SQL carries no restricted-role predicate and no extra parameter', async () => {
    await fetchUnmatchedCandidates(10, 0);
    expect(String(query.mock.calls[0][0])).not.toContain('ax.candidate_id');
    expect(query.mock.calls[0][1]).toEqual([10, 0]);
    await countUnmatchedCandidates();
    expect(String(queryOne.mock.calls[queryOne.mock.calls.length - 1][0])).not.toContain('ax.candidate_id');
  });
});
