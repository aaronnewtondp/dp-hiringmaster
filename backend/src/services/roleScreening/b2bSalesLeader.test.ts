import { describe, it, expect } from 'vitest';
import { B2B_SCORING, GATING_KEYS, NOT_HIRING, NOT_HIRING_MAPPING, OPEN_QUESTIONS, QUESTIONS, matchFormQuestion } from './b2bSalesLeader.js';
import { Q } from './fixtures.js';

describe('the B2B sales leader profile', () => {
  it('matches each of the six form questions by its real title, with or without the role prefix', () => {
    for (const [key, title] of Object.entries(Q)) {
      expect(matchFormQuestion(title)).toBe(key === 'F1B' ? 'F1' : key);
      expect(matchFormQuestion(title.replace(/^VP - B2B Sales: /, ''))).toBe(key === 'F1B' ? 'F1' : key);
    }
  });
  it('does not match any other form question', () => {
    for (const t of ['Mention any relevant qualifications, skills, experience to support your application', 'Current CTC', '', 'How many sellers do you like?']) expect(matchFormQuestion(t)).toBeNull();
    expect(matchFormQuestion(undefined)).toBeNull();
    expect(matchFormQuestion(42 as unknown as string)).toBeNull();
  });
  it('gates on F1-F5 (HR questions 1-6 and 8) and not on the travel question', () => {
    expect(GATING_KEYS).toEqual(['F1', 'F2', 'F3', 'F4', 'F5']);
    expect(QUESTIONS.find(q => q.key === 'F6')?.gating).toBe(false);
    expect(QUESTIONS.flatMap(q => (q.gating ? q.hrQuestions : [])).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 8]);
  });
  it('carries the eight not-hiring bullets and NOT the guide\'s 9th (a positive signal), which is recorded as an open question', () => {
    expect(NOT_HIRING.map(n => n.id)).toEqual(['N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7', 'N8']);
    expect(NOT_HIRING.some(n => /built from small to larger|startup challenge/i.test(n.label))).toBe(false);
    expect(OPEN_QUESTIONS.join(' ')).toMatch(/built from small to larger/);
  });
  it('maps every not-hiring item and only to real gating questions', () => {
    expect(Object.keys(NOT_HIRING_MAPPING).sort()).toEqual(NOT_HIRING.map(n => n.id).sort());
    for (const qs of Object.values(NOT_HIRING_MAPPING)) for (const q of qs) expect(GATING_KEYS).toContain(q);
  });
  it('keeps the product numbers in one place', () => {
    expect(B2B_SCORING).toMatchObject({ question: { PASS: 0, FLAG: 0.5, FAIL: 2 }, travelFlag: 0.25, travelFail: 2, notHiringHit: 1.5, floor: -6, caps: { failOrCoreHit: 4, twoFlags: 6.5 } });
    expect(B2B_SCORING.coreNotHiring).toEqual(['N1', 'N2']);
  });
});
