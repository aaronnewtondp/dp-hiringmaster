import { describe, it, expect } from 'vitest';
import { readRepoFile } from '../test/backendSource.ts';
import { ANSWER_KEYS, fmtDelta, verdictFor } from './roleScreening.ts';
import { F_QUESTIONS, roleScreening } from '../test/roleScreeningFixtures.ts';

describe('ANSWER_KEYS twin of the backend guide key', () => {
  const src = readRepoFile('backend/src/services/roleScreening/b2bSalesLeader.ts');
  for (const [key, k] of Object.entries(ANSWER_KEYS)) {
    it(`${key}: pass, flag and fail wording equals the backend's`, () => {
      const block = src.slice(src.indexOf(`key: '${key}'`));
      const norm = (t: string) => t.replace(/\\'/g, "'");
      for (const text of [k.pass, k.flag, k.fail]) expect(norm(block.slice(0, 1800))).toContain(norm(text.replace(/'/g, "\\'")).replace(/\\'/g, "'"));
    });
  }
});

describe('verdictFor / fmtDelta', () => {
  it('prefers the exact title, falls back to wording, returns null otherwise', () => {
    const rs = roleScreening();
    expect(verdictFor(rs, F_QUESTIONS.F2)?.key).toBe('F2');
    expect(verdictFor(rs, 'x which industries have you personally sold to y')?.key).toBe('F3');
    expect(verdictFor(rs, 'CTC?')).toBeNull();
    expect(verdictFor(null, F_QUESTIONS.F1)).toBeNull();
    expect(verdictFor(roleScreening({ status: 'pending' }), F_QUESTIONS.F1)).toBeNull();
  });
  it('formats deltas', () => {
    expect(fmtDelta(-2)).toBe('−2');
    expect(fmtDelta(-0.25)).toBe('−0.25');
    expect(fmtDelta(0)).toBe('0');
  });
});
