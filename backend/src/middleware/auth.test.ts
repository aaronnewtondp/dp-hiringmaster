import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import jwt from 'jsonwebtoken';
import type { Request, Response } from 'express';
import { authenticate, invalidateUserAccess, isHRTier, isSmokeAccount, canSeeCompForRole, stripRestrictedFields } from './auth.js';
import { Persona } from '../types/index.js';
import { fakeDb } from '../test/fakeDb.js';

// authenticate() now also asks the database whether the account is still active; the shared fake answers "active" by default.
// (The active-check behaviour itself is in auth.activeCheck.test.ts.)
vi.mock('../db/index.js', async () => (await import('../test/fakeDb.js')).dbModule());
beforeEach(() => { fakeDb.reset(); invalidateUserAccess(); });

describe('isHRTier', () => {
  it('is true for hr_recruiter, leadership, and super_admin', () => {
    expect(isHRTier('hr_recruiter')).toBe(true);
    expect(isHRTier('leadership')).toBe(true);
    expect(isHRTier('super_admin')).toBe(true);
  });

  it('is false for hiring_manager', () => {
    expect(isHRTier('hiring_manager')).toBe(false);
  });
});

describe('canSeeCompForRole', () => {
  it('is always true for any HR-tier persona, regardless of role ownership', () => {
    expect(canSeeCompForRole('hr_recruiter', 'Anyone', 'Someone Else')).toBe(true);
    expect(canSeeCompForRole('leadership', 'Anyone', null)).toBe(true);
    expect(canSeeCompForRole('super_admin', 'Anyone', undefined)).toBe(true);
  });

  it('is true for a hiring_manager whose name matches the role’s hiring_manager_name', () => {
    expect(canSeeCompForRole('hiring_manager', 'Alex Kumar', 'Alex Kumar')).toBe(true);
  });

  it('matches case-insensitively and ignores surrounding whitespace', () => {
    expect(canSeeCompForRole('hiring_manager', '  alex KUMAR  ', 'Alex Kumar')).toBe(true);
  });

  it('is false for a hiring_manager whose name does not match', () => {
    expect(canSeeCompForRole('hiring_manager', 'Alex Kumar', 'Someone Else')).toBe(false);
  });

  it('is false for a hiring_manager when the role has no hiring_manager_name set', () => {
    expect(canSeeCompForRole('hiring_manager', 'Alex Kumar', null)).toBe(false);
    expect(canSeeCompForRole('hiring_manager', 'Alex Kumar', undefined)).toBe(false);
  });

  it('a role can have several Hiring Managers: every listed person qualifies, nobody else does', () => {
    const field = 'Mandeep Dagar, Piyush Negi';
    expect(canSeeCompForRole('hiring_manager', 'Mandeep Dagar', field)).toBe(true);
    expect(canSeeCompForRole('hiring_manager', 'piyush negi', field)).toBe(true);
    expect(canSeeCompForRole('hiring_manager', 'Someone Else', field)).toBe(false);
  });

  it('a whole name must match — a prefix or a longer name is not the same person', () => {
    expect(canSeeCompForRole('hiring_manager', 'Amit', 'Amit Gosain')).toBe(false);
    expect(canSeeCompForRole('hiring_manager', 'Amit Gosain', 'Amit')).toBe(false);
    expect(canSeeCompForRole('hiring_manager', 'Amit', 'Amit Gosain, Amit')).toBe(true);
  });

  it('only the hiring_manager persona is ever matched by name: any other persona string stays false even when listed', () => {
    expect(canSeeCompForRole('viewer' as never, 'Alex', 'Alex, Piyush Negi')).toBe(false);
    expect(canSeeCompForRole('interviewer' as never, 'Piyush Negi', 'Mandeep Dagar, Piyush Negi')).toBe(false);
  });

  it('invisible whitespace pasted into the field does not hide a listed person', () => {
    expect(canSeeCompForRole('hiring_manager', 'Piyush Negi', 'Mandeep Dagar,\u00a0Piyush Negi')).toBe(true);
  });
});

describe('stripRestrictedFields', () => {
  const sample = {
    id: 'A0001',
    title: 'Some Role',
    ctc_band: '20-25 LPA',
    role_ctc_band: '20-25 LPA',
    internal_risk_notes: 'secret',
    agency_fee_estimate: 500000,
    offer_ctc_fixed: 2200000,
    offer_ctc_variable: 200000,
    hr_comp_alignment: 'aligned',
    current_ctc_fixed: 1800000,
    current_ctc_variable: 100000,
    current_esops: 0,
    expected_ctc: 2100000,
    ectc: 2100000,
    candidate_ctc_fixed: 1800000,
    candidate_ctc_variable: 100000,
    candidate_expected_ctc: 2100000,
  };

  it('passes every field through unchanged when canSeeComp is true', () => {
    const result = stripRestrictedFields(sample, 'hiring_manager', true);
    expect(result).toEqual(sample);
  });

  it('strips every restricted field when canSeeComp is false, keeping non-restricted fields intact', () => {
    const result = stripRestrictedFields(sample, 'hiring_manager', false);
    expect(result.id).toBe('A0001');
    expect(result.title).toBe('Some Role');
    for (const field of [
      'ctc_band', 'role_ctc_band', 'internal_risk_notes', 'agency_fee_estimate',
      'offer_ctc_fixed', 'offer_ctc_variable', 'hr_comp_alignment',
      'current_ctc_fixed', 'current_ctc_variable', 'current_esops', 'expected_ctc', 'ectc',
      'candidate_ctc_fixed', 'candidate_ctc_variable', 'candidate_expected_ctc',
    ]) {
      expect(result).not.toHaveProperty(field);
    }
  });

  it('defaults canSeeComp to isHRTier(persona) when not explicitly passed', () => {
    const hrResult = stripRestrictedFields(sample, 'hr_recruiter' as Persona);
    expect(hrResult).toEqual(sample);

    const hmResult = stripRestrictedFields(sample, 'hiring_manager' as Persona);
    expect(hmResult).not.toHaveProperty('ctc_band');
  });

  it('does not mutate the original object', () => {
    const copy = { ...sample };
    stripRestrictedFields(sample, 'hiring_manager', false);
    expect(sample).toEqual(copy);
  });
});

describe('stripRestrictedFields: role screening stays with HR-tier', () => {
  const app = {
    id: 'A1', ctc_band: '35-55', role_screening: { status: 'completed' }, role_screening_profile: 'b2b_sales_leader',
    score_red_flags: ['Thin pipeline', 'Role screening: Not-hiring match: x'],
    score_summary: 'Strong sales. Role screening: HR screen: fail; adjustment -2. Portfolio review: 6/10.',
  };
  it.each(['hiring_manager'] as Persona[])('removes the verdicts, the profile and the derived lines for %s, even as the role\'s named manager (canSeeComp true)', (persona) => {
    for (const canSee of [true, false]) {
      const r = stripRestrictedFields(app, persona, canSee) as Record<string, unknown>;
      expect(r).not.toHaveProperty('role_screening');
      expect(r).not.toHaveProperty('role_screening_profile');
      expect(r.score_red_flags).toEqual(['Thin pipeline']);
      expect(r.score_summary).toBe('Strong sales. Portfolio review: 6/10.');
    }
  });
  it.each(['hr_recruiter', 'leadership', 'super_admin'] as Persona[])('leaves everything for %s', (persona) => {
    expect(stripRestrictedFields(app, persona)).toEqual(app);
  });
  it('does not mutate its input and passes an object without screening through untouched', () => {
    const copy = JSON.parse(JSON.stringify(app));
    stripRestrictedFields(app, 'hiring_manager', true);
    expect(app).toEqual(copy);
    const plain = { id: 'A2', score_red_flags: ['x'] };
    expect(stripRestrictedFields(plain, 'hiring_manager', true)).toBe(plain);
  });
});

describe('isSmokeAccount', () => {
  it('is true only for an address on the reserved hms-smoke.invalid domain', () => {
    expect(isSmokeAccount('smoke.leadership@hms-smoke.invalid')).toBe(true);
    expect(isSmokeAccount('  Smoke.HM@HMS-SMOKE.INVALID ')).toBe(true);
    expect(isSmokeAccount('aaron.newton@digitalpaani.com')).toBe(false);
    expect(isSmokeAccount('x@evil-hms-smoke.invalid.com')).toBe(false);
    expect(isSmokeAccount('x@sub.hms-smoke.invalid')).toBe(false);          // only the domain itself
    expect(isSmokeAccount(undefined)).toBe(false);
    expect(isSmokeAccount(42)).toBe(false);
  });
});

describe('authenticate — smoke-test accounts are read-only', () => {
  const SECRET = 'unit-test-secret';
  const run = async (email: string, method: string) => {
    process.env.JWT_SECRET = SECRET;
    const token = jwt.sign({ userId: 'u1', email, persona: 'leadership', name: 'Smoke' }, SECRET);
    const req = { headers: { authorization: `Bearer ${token}` }, method } as unknown as Request;
    const json = vi.fn();
    const res = { status: vi.fn().mockReturnValue({ json }) } as unknown as Response;
    const next = vi.fn();
    await authenticate(req, res, next);
    return { next, status: (res.status as ReturnType<typeof vi.fn>).mock.calls[0]?.[0], body: json.mock.calls[0]?.[0] };
  };

  it('lets a smoke account read', async () => {
    for (const m of ['GET', 'HEAD', 'OPTIONS']) expect((await run('smoke.hm@hms-smoke.invalid', m)).next).toHaveBeenCalledTimes(1);
  });

  it('refuses every method that could change data, with a 403 that says why', async () => {
    for (const m of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      const r = await run('smoke.leadership@hms-smoke.invalid', m);
      expect(r.next, m).not.toHaveBeenCalled();
      expect(r.status, m).toBe(403);
      expect(r.body.error).toMatch(/read-only/i);
    }
  });

  it('does not touch anyone else — a real user can still write', async () => {
    for (const m of ['GET', 'POST', 'PATCH', 'DELETE']) expect((await run('aaron.newton@digitalpaani.com', m)).next, m).toHaveBeenCalledTimes(1);
  });

  it('still answers 401 for a missing or invalid token (the guard runs only after the token is verified)', async () => {
    const json = vi.fn();
    const res = { status: vi.fn().mockReturnValue({ json }) } as unknown as Response;
    await authenticate({ headers: {}, method: 'POST' } as unknown as Request, res, vi.fn());
    expect((res.status as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(401);
  });
});

describe('authenticate — a token that is not valid is refused with 401 and never reaches next()', () => {
  const SECRET = 'unit-test-secret';
  const SMOKE = 'smoke.leadership@hms-smoke.invalid';
  const claims = { userId: 'u1', email: 'hr.user@example.test', persona: 'hr_recruiter', name: 'Unit Test' };
  let saved: string | undefined;
  beforeEach(() => { saved = process.env.JWT_SECRET; process.env.JWT_SECRET = SECRET; });
  afterEach(() => { vi.useRealTimers(); if (saved === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = saved; });

  /** Calls authenticate() with `authorization` and returns what the middleware did. */
  async function call(authorization: string | undefined, method = 'GET') {
    const json = vi.fn();
    const res = { status: vi.fn().mockReturnValue({ json }) } as unknown as Response;
    const req = { headers: authorization === undefined ? {} : { authorization }, method } as unknown as Request;
    const next = vi.fn();
    await authenticate(req, res, next);
    return { next, req, status: (res.status as ReturnType<typeof vi.fn>).mock.calls.map(c => c[0]), body: json.mock.calls.map(c => c[0]) };
  }
  const refused = (r: Awaited<ReturnType<typeof call>>, message: RegExp) => {
    expect(r.next).not.toHaveBeenCalled();
    expect(r.status).toEqual([401]);                   // exactly one answer, and it is a 401
    expect(r.body[0].error).toMatch(message);
    expect(r.req.user).toBeUndefined();                // nothing from a refused token is trusted
  };

  it('control: a well-formed token signed with the right secret is accepted and its claims are attached to the request', async () => {
    const r = await call(`Bearer ${jwt.sign(claims, SECRET)}`);
    expect(r.next).toHaveBeenCalledTimes(1);
    expect(r.status).toEqual([]);
    expect(r.req.user).toMatchObject({ userId: 'u1', persona: 'hr_recruiter' });
  });

  it('a token signed with a different secret (bad signature) is refused', async () => {
    refused(await call(`Bearer ${jwt.sign(claims, 'some-other-secret')}`), /invalid or expired/i);
  });

  it('a token whose payload was edited after signing (persona escalated, signature kept) is refused', async () => {
    const [header, , signature] = jwt.sign(claims, SECRET).split('.');
    const forged = Buffer.from(JSON.stringify({ ...claims, persona: 'super_admin' })).toString('base64url');
    refused(await call(`Bearer ${header}.${forged}.${signature}`), /invalid or expired/i);
  });

  it('an expired token is refused, and the same token is accepted a moment before it expires (the clock is faked, not slept)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-15T10:00:00Z'));
    const token = jwt.sign(claims, SECRET, { expiresIn: 60 });
    vi.setSystemTime(new Date('2026-03-15T10:00:59Z'));
    expect((await call(`Bearer ${token}`)).next).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2026-03-15T10:01:01Z'));
    refused(await call(`Bearer ${token}`), /invalid or expired/i);
  });

  it('a token that is not yet valid (nbf in the future) is refused', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-15T10:00:00Z'));
    refused(await call(`Bearer ${jwt.sign(claims, SECRET, { notBefore: 3600 })}`), /invalid or expired/i);
  });

  it.each([
    ['plain text', 'not-a-jwt'],
    ['two segments', 'aaa.bbb'],
    ['four segments', 'aaa.bbb.ccc.ddd'],
    ['three empty segments', '..'],
    ['segments that are not base64 JSON', 'aaa.bbb.ccc'],
    ['whitespace', '   '],
  ])('a malformed token (%s) is refused', async (_name, token) => {
    refused(await call(`Bearer ${token}`), /invalid or expired|no token/i);
  });

  it('an unsigned token (alg "none") is refused', async () => {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    refused(await call(`Bearer ${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims)}.`), /invalid or expired/i);
  });

  it('every HMAC variant is accepted only with the right secret', async () => {
    expect((await call(`Bearer ${jwt.sign(claims, SECRET, { algorithm: 'HS512' })}`)).next).toHaveBeenCalledTimes(1);
    refused(await call(`Bearer ${jwt.sign(claims, 'wrong', { algorithm: 'HS512' })}`), /invalid or expired/i);
  });

  it('with JWT_SECRET missing from the environment every token is refused (a server that lost its secret fails closed, never open)', async () => {
    const token = jwt.sign(claims, SECRET);
    delete process.env.JWT_SECRET;
    refused(await call(`Bearer ${token}`), /invalid or expired/i);
  });

  it.each([
    ['no Authorization header at all', undefined],
    ['an empty Bearer value', 'Bearer '],
    ['a scheme other than Bearer', 'Basic dXNlcjpwYXNz'],
    ['a lower-case scheme', 'bearer abc'],
    ['the bare token without a scheme', 'abc.def.ghi'],
  ])('%s is answered "no token" with 401', async (_name, header) => {
    refused(await call(header), /no token provided/i);
  });

  it('a smoke-test account with a BAD token is refused with 401, not 403 (the read-only guard runs only after the token verifies)', async () => {
    for (const method of ['GET', 'POST', 'DELETE']) {
      refused(await call(`Bearer ${jwt.sign({ ...claims, email: SMOKE }, 'some-other-secret')}`, method), /invalid or expired/i);
    }
  });
});
