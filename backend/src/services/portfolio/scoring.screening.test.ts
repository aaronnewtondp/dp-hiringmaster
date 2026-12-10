import { describe, it, expect, vi, beforeEach } from 'vitest';

// applyPortfolioOutcome recomputes score_avg from the 8 stored scores + the portfolio score. A role that also has a COMPLETED role screening must keep
// that screening's adjustment and caps (applyStoredScreening); every other application is computed exactly as before.
const clientQuery = vi.fn();
vi.mock('../../db/index.js', () => ({ transaction: async (fn: (c: { query: typeof clientQuery }) => unknown) => fn({ query: clientQuery }) }));

import { applyPortfolioOutcome } from './scoring.js';

const BASE = { score_technical: 8, score_experience: 8, score_industry_fit: 8, score_culture_fit: 8, score_role_alignment: 8, score_trajectory: 8, score_leadership: 8, score_communication: 8 };
function row(extra: Record<string, unknown>) { return { id: 'A1', candidate_id: 'C1', role_id: 'R9', stage: 'Applied and Screened', score_summary: 's', score_red_flags: [], ...BASE, ...extra }; }
const written = () => clientQuery.mock.calls.find(c => /SET\s+score_portfolio/.test(String(c[0])))![1] as unknown[];

beforeEach(() => { clientQuery.mockReset(); });
const arrange = (r: Record<string, unknown>) => clientQuery.mockImplementation(async (sql: string) => (/FOR UPDATE/.test(sql) ? { rows: [r] } : { rows: [] }));
const outcome = { status: 'completed' as const, score: 4, note: 'n', redFlags: [] };

describe('applyPortfolioOutcome with a role screening', () => {
  it('no screening: the plain 9-score average (unchanged)', async () => {
    arrange(row({ role_screening: null }));
    await applyPortfolioOutcome('A1', outcome);
    expect(written()[2]).toBe(7.6);                                   // (8*8 + 4) / 9
  });
  it('a completed screening: its adjustment and cap are applied to the recomputed average', async () => {
    arrange(row({ role_screening: { status: 'completed', adjustment: -1.5, caps: [{ max: 6.5 }] } }));
    await applyPortfolioOutcome('A1', outcome);
    expect(written()[2]).toBe(6.1);                                    // 7.6 - 1.5 = 6.1, under the 6.5 cap
  });
  it('the cap lowers a higher average', async () => {
    arrange(row({ role_screening: { status: 'completed', adjustment: -0.5, caps: [{ max: 4 }] } }));
    await applyPortfolioOutcome('A1', outcome);
    expect(written()[2]).toBe(4);
  });
  it('a failed or pending screening changes nothing', async () => {
    arrange(row({ role_screening: { status: 'failed', adjustment: -2 } }));
    await applyPortfolioOutcome('A1', outcome);
    expect(written()[2]).toBe(7.6);
  });
});
