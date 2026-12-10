import { describe, it, expect } from 'vitest';
import { applyStoredScreening, hrScreenResult, rawQuestionPenalty, scoreScreening } from './scoring.js';
import type { NotHiringId, NotHiringVerdict, QuestionKey, Verdict } from './types.js';

const allPass = (): Partial<Record<QuestionKey, Verdict>> => ({ F1: 'PASS', F2: 'PASS', F3: 'PASS', F4: 'PASS', F5: 'PASS', F6: 'PASS' });
const none = (): Partial<Record<NotHiringId, NotHiringVerdict>> => ({ N1: 'no_hit', N2: 'no_hit', N3: 'no_hit', N4: 'no_hit', N5: 'no_hit', N6: 'no_hit', N7: 'no_hit', N8: 'no_hit' });
const run = (q: Partial<Record<QuestionKey, Verdict>>, n: Partial<Record<NotHiringId, NotHiringVerdict>> = none(), base = 8) => scoreScreening({ questions: q, notHiring: n, base });

describe('per-question penalties', () => {
  it('FAIL -2.0, FLAG -0.5, PASS 0 on a gating question', () => {
    expect(rawQuestionPenalty('F1', 'FAIL')).toBe(2);
    expect(rawQuestionPenalty('F4', 'FLAG')).toBe(0.5);
    expect(rawQuestionPenalty('F5', 'PASS')).toBe(0);
  });
  it('travel: a FAIL costs 2.0, a FLAG 0.25, PASS nothing', () => {
    expect(rawQuestionPenalty('F6', 'FLAG')).toBe(0.25);
    expect(rawQuestionPenalty('F6', 'PASS')).toBe(0);
    expect(rawQuestionPenalty('F6', 'FAIL')).toBe(2);
  });
});

describe('scoreScreening', () => {
  it('all pass, no hits: no adjustment, no caps, final = base', () => {
    const s = run(allPass());
    expect(s).toMatchObject({ adjustment: 0, final: 8, caps: [], capLowered: false });
  });
  it('one FLAG: -0.5 and no cap', () => {
    const s = run({ ...allPass(), F3: 'FLAG' });
    expect(s).toMatchObject({ adjustment: -0.5, final: 7.5, caps: [] });
  });
  it('two FLAGs on F1-F5 cap the final at 6.5; a FLAG on F6 does not count towards it', () => {
    const two = run({ ...allPass(), F1: 'FLAG', F2: 'FLAG' }, none(), 9);
    expect(two.adjustment).toBe(-1);
    expect(two.caps.map(c => c.id)).toEqual(['two_flags']);
    expect(two.final).toBe(6.5);
    expect(two.capLowered).toBe(true);
    const travel = run({ ...allPass(), F1: 'FLAG', F6: 'FLAG' }, none(), 9);
    expect(travel.caps).toEqual([]);
    expect(travel.adjustment).toBe(-0.75);
  });
  it('a FAIL on F1-F5 deducts 2 and caps the final at 4.0', () => {
    const s = run({ ...allPass(), F4: 'FAIL' }, none(), 9);
    expect(s.adjustment).toBe(-2);
    expect(s.final).toBe(4);
    expect(s.caps.map(c => c.id)).toEqual(['gating_fail']);
  });
  it('the cap only lowers: a low base stays low', () => {
    expect(run({ ...allPass(), F4: 'FAIL' }, none(), 3).final).toBe(1);
    expect(run(allPass(), none(), 3).final).toBe(3);
  });
  it('a not-hiring hit costs 1.5; unclear and no_hit cost nothing', () => {
    expect(run(allPass(), { ...none(), N6: 'hit' }).adjustment).toBe(-1.5);
    expect(run(allPass(), { ...none(), N6: 'unclear', N4: 'unclear' }).adjustment).toBe(0);
  });
  it('a confirmed N1 or N2 hit caps the final at 4.0; other hits do not cap', () => {
    for (const id of ['N1', 'N2'] as const) {
      const s = run(allPass(), { ...none(), [id]: 'hit' }, 9);
      expect(s.caps.map(c => c.id)).toEqual(['core_not_hiring']);
      expect(s.final).toBe(4);
    }
    expect(run(allPass(), { ...none(), N3: 'hit', N4: 'hit' }, 9).caps).toEqual([]);
  });
  it('the total never goes below -6.0 and the final never below 0', () => {
    const q = { F1: 'FAIL', F2: 'FAIL', F3: 'FAIL', F4: 'FAIL', F5: 'FAIL', F6: 'FLAG' } as const;
    const n = { N1: 'hit', N2: 'hit', N3: 'hit', N4: 'hit', N5: 'hit', N6: 'hit', N7: 'hit', N8: 'hit' } as const;
    const s = run(q, n, 9);
    expect(s.adjustment).toBe(-6);
    expect(s.final).toBe(3);
    expect(run(q, n, 2).final).toBe(0);
  });
  it('the lowest applicable cap wins', () => {
    const s = run({ ...allPass(), F1: 'FLAG', F2: 'FLAG', F3: 'FAIL' }, none(), 10);
    expect(s.caps.map(c => c.max).sort()).toEqual([4, 6.5]);
    expect(s.final).toBe(4);
  });
  it('is pure and idempotent: the same inputs give the same output, and the base is never read from a previous result', () => {
    const a = run({ ...allPass(), F2: 'FLAG' }, { ...none(), N3: 'hit' }, 7.4);
    const b = run({ ...allPass(), F2: 'FLAG' }, { ...none(), N3: 'hit' }, 7.4);
    expect(a).toEqual(b);
  });

  describe('no double counting of one fact', () => {
    it('F3 FAIL and an N1 hit (both: no industry): only the larger counts - the question (2.0 vs 1.5)', () => {
      const s = run({ ...allPass(), F3: 'FAIL' }, { ...none(), N1: 'hit' }, 9);
      expect(s.adjustment).toBe(-2);
      expect(s.notHiringCountedUnder.N1).toBe('F3');
      expect(s.notHiringPenalty.N1).toBe(0);
      expect(s.questionPenalty.F3).toBe(2);
      expect(s.caps.map(c => c.id).sort()).toEqual(['core_not_hiring', 'gating_fail']);   // caps follow the verdicts, not the dropped duplicate
    });
    it('F1 FAIL and an N2 hit: -2.0 once', () => {
      expect(run({ ...allPass(), F1: 'FAIL' }, { ...none(), N2: 'hit' }, 9).adjustment).toBe(-2);
    });
    it('F2 FLAG (products only) and an N3 hit: the hit (1.5) is larger, the FLAG is dropped', () => {
      const s = run({ ...allPass(), F2: 'FLAG' }, { ...none(), N3: 'hit' }, 9);
      expect(s.adjustment).toBe(-1.5);
      expect(s.questionCountedUnder.F2).toBe('N3');
      expect(s.questionPenalty.F2).toBe(0);
      expect(s.notHiringPenalty.N3).toBe(1.5);
    });
    it('F2 and F3 FLAGs with one N1 hit: the two flags rest on the same fact and are dropped; the hit counts once', () => {
      const s = run({ ...allPass(), F2: 'FLAG', F3: 'FLAG' }, { ...none(), N1: 'hit' }, 9);
      expect(s.adjustment).toBe(-1.5);
      expect(s.questionCountedUnder).toEqual({ F3: 'N1', F2: 'N1' });
      expect(s.caps.map(c => c.id).sort()).toEqual(['core_not_hiring', 'two_flags']);
    });
    it('F5 FLAG with an N5 hit: -1.5 once; F4 FAIL with an N7 hit: -2.0 once', () => {
      expect(run({ ...allPass(), F5: 'FLAG' }, { ...none(), N5: 'hit' }).adjustment).toBe(-1.5);
      expect(run({ ...allPass(), F4: 'FAIL' }, { ...none(), N7: 'hit' }).adjustment).toBe(-2);
    });
    it('items with no form question (N4, N6, N8) always count on top of any question', () => {
      expect(run({ ...allPass(), F1: 'FAIL' }, { ...none(), N4: 'hit', N6: 'hit', N8: 'hit' }).adjustment).toBe(-6);
    });
    it('a hit whose mapped question passed is still counted (the answer did not carry the fact)', () => {
      const s = run(allPass(), { ...none(), N1: 'hit' });
      expect(s.adjustment).toBe(-1.5);
      expect(s.notHiringCountedUnder.N1).toBeUndefined();
    });
    it('REVIEW: F2 FAIL and F3 FAIL are two facts; an N1 hit is paid by one of them, the other still costs 2.0', () => {
      const s = run({ ...allPass(), F2: 'FAIL', F3: 'FAIL' }, { ...none(), N1: 'hit' }, 9);
      expect(s.adjustment).toBe(-4);
      expect(s.questionPenalty).toMatchObject({ F2: 2, F3: 2 });
      expect(s.notHiringCountedUnder.N1).toBe('F3');
      expect(s.final).toBe(4);
    });
    it('REVIEW: F3 FAIL carrying an N1 hit does not swallow an independent F2 FLAG', () => {
      expect(run({ ...allPass(), F3: 'FAIL', F2: 'FLAG' }, { ...none(), N1: 'hit' }, 9).adjustment).toBe(-2.5);
    });
    it('independent questions are never merged: F2 FLAG + F3 FLAG without a hit cost 1.0', () => {
      expect(run({ ...allPass(), F2: 'FLAG', F3: 'FLAG' }).adjustment).toBe(-1);
    });
  });

  it('a missing question (not on the application) simply adds nothing', () => {
    const s = scoreScreening({ questions: { F1: 'PASS' }, notHiring: {}, base: 7 });
    expect(s).toMatchObject({ adjustment: 0, final: 7 });
  });
});

describe('hrScreenResult', () => {
  it('pass_to_mansi when F1-F5 are all PASS (an F6 FLAG is irrelevant)', () => expect(hrScreenResult({ ...allPass(), F6: 'FLAG' })).toBe('pass_to_mansi'));
  it('an F6 FAIL makes the result fail', () => expect(hrScreenResult({ ...allPass(), F6: 'FAIL' })).toBe('fail'));
  it('F6 FAIL: -2.0, caps the final at 4.0, idempotent recompute', () => {
    const a = run({ ...allPass(), F6: 'FAIL' }, none(), 9);
    expect(a.adjustment).toBe(-2);
    expect(a.caps.map(c => c.id)).toEqual(['gating_fail']);
    expect(a.final).toBe(4);
    expect(run({ ...allPass(), F6: 'FAIL' }, none(), 9)).toEqual(a);
    expect(run({ ...allPass(), F6: 'FAIL' }, none(), 5).final).toBe(3);
  });
  it('review when no FAIL but a FLAG', () => expect(hrScreenResult({ ...allPass(), F2: 'FLAG' })).toBe('review'));
  it('fail when any FAIL', () => expect(hrScreenResult({ ...allPass(), F2: 'FLAG', F5: 'FAIL' })).toBe('fail'));
  it('incomplete when a gating answer is missing and nothing failed or was flagged', () => expect(hrScreenResult({ F1: 'PASS', F2: 'PASS' })).toBe('incomplete'));
  it('a FAIL or FLAG outranks incomplete', () => {
    expect(hrScreenResult({ F1: 'FAIL' })).toBe('fail');
    expect(hrScreenResult({ F1: 'FLAG' })).toBe('review');
  });
});

describe('applyStoredScreening (the portfolio fold recomputes the average and must keep the adjustment)', () => {
  const stored = { status: 'completed', adjustment: -2, caps: [{ max: 4 }, { max: 6.5 }] };
  it('adds the adjustment and applies the lowest cap', () => {
    expect(applyStoredScreening(8, stored)).toBe(4);
    expect(applyStoredScreening(5, stored)).toBe(3);
    expect(applyStoredScreening(1, stored)).toBe(0);
  });
  it('no stored screening, a failed one, or junk: the average is untouched', () => {
    expect(applyStoredScreening(7.3, null)).toBe(7.3);
    expect(applyStoredScreening(7.3, undefined)).toBe(7.3);
    expect(applyStoredScreening(7.3, { status: 'failed', adjustment: -2 })).toBe(7.3);
    expect(applyStoredScreening(7.3, { status: 'completed', adjustment: 'x' })).toBe(7.3);
    expect(applyStoredScreening(7.3, 'junk')).toBe(7.3);
  });
  it('agrees with scoreScreening on the same inputs', () => {
    const s = run({ ...allPass(), F1: 'FLAG', F2: 'FLAG' }, { ...none(), N6: 'hit' }, 8.2);
    expect(applyStoredScreening(8.2, { status: 'completed', adjustment: s.adjustment, caps: s.caps })).toBe(s.final);
  });
});
