import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// routes/interviews.ts and routes/refChecks.ts on a RESTRICTED role (roles.is_restricted + role_access): a hidden role's rounds and
// reference checks answer exactly like ones that do not exist (never 403, never 401), before any write or Calendar/Gmail side effect;
// the "feedback is open to any persona on a round with nobody listed" rule never lifts it; and for a restricted role every
// interviewer and cc must be on its allow-list (the shared hr@ inbox is not copied on its invites).
// Real routers, real authenticate / require* middleware; the database, Calendar and Gmail are replaced.

const h = vi.hoisted(() => ({ createInterviewCalendarEvent: vi.fn(), sendAssignmentEmail: vi.fn(), runResumeIQScoring: vi.fn() }));
vi.mock('../db/index.js', async () => (await import('../test/fakeDb.js')).dbModule());
vi.mock('../services/calendarService.js', () => ({ createInterviewCalendarEvent: h.createInterviewCalendarEvent }));
vi.mock('../services/gmailService.js', () => ({ sendAssignmentEmail: h.sendAssignmentEmail }));
vi.mock('../services/resumeIQTrigger.js', () => ({ runResumeIQScoring: h.runResumeIQScoring }));

import interviewsRouter from './interviews.js';
import refChecksRouter from './refChecks.js';
import { fakeDb } from '../test/fakeDb.js';
import { setRestrictedRoles, clearRestrictedRoles } from '../test/restrictedRoles.js';
import { invalidateUserAccess } from '../middleware/auth.js';
import { ApiClient, TEST_JWT_SECRET, TEST_USERS, buildApp, setEnv, type Actor } from '../test/routeHarness.js';
import type { JwtPayload } from '../types/index.js';

const api = new ApiClient(buildApp(app => {
  app.use('/api/interviews', interviewsRouter);
  app.use('/api/ref-checks', refChecksRouter);
}));
let restoreEnv: () => void = () => undefined;

const ROLE = 'R0023';
const OPEN_ROLE = 'R9001';
const APP_ID = 'A9023';
const ROUND_ID = 'IR9023';
const ALLOWED_ADMIN = TEST_USERS.super_admin;                                   // on the list
const ALLOWED_HR = TEST_USERS.hr_recruiter;                                      // on the list
const OTHER_HR: JwtPayload = { userId: 'U9010', email: 'other.hr@example.test', name: 'Other HR', persona: 'hr_recruiter' };   // an HR user NOT on the list
const NOT_ALLOWED: Array<[string, Actor]> = [
  ['an HR user who is not on the list', OTHER_HR], ['leadership', 'leadership'], ['a hiring_manager', 'hiring_manager'],
];
const ALLOWED_EMAILS = [{ email: ALLOWED_ADMIN.email }, { email: ALLOWED_HR.email }];

const ROUND = { id: ROUND_ID, application_id: APP_ID, round_name: 'Round 1', round_type: 'Standard', round_number: 1, interviewer_emails: null as string[] | null, feedback_status: 'Pending' };
const ASSIGNMENT_ROUND = { ...ROUND, id: 'IR9024', round_name: 'Assignment', round_type: 'Assignment' };
const FEEDBACK = { overall_assessment: 'Solid', scores_per_area: { Technical: 4 }, round_recommendation: 'Proceed' };
const nothingWritten = () => { expect(fakeDb.writes()).toEqual([]); expect(fakeDb.tx.started).toBe(0); };
const noSideEffects = () => { expect(h.createInterviewCalendarEvent).not.toHaveBeenCalled(); expect(h.sendAssignmentEmail).not.toHaveBeenCalled(); };

const ROLE_OF_APP = /^SELECT role_id FROM applications WHERE id=\$1$/;
const ROUND_SQL = /^SELECT \* FROM interview_rounds WHERE id=\$1$/;
const EMAIL_LOOKUP = /^SELECT lower\(email\) AS email FROM users WHERE id = ANY\(\$1::uuid\[\]\) AND is_active = true$/;
const APP_LOOKUP = /^SELECT a\.candidate_id, a\.role_id, c\.full_name AS candidate_name/;
const INSERT_ROUND = /^INSERT INTO interview_rounds/;

function programRound(round: Record<string, unknown> | null, roleId: string | null = ROLE) {
  fakeDb.whenOne(ROUND_SQL, round);
  fakeDb.whenOne(ROLE_OF_APP, roleId === null ? null : { role_id: roleId });
  fakeDb.whenOne(/^SELECT candidate_id, role_id FROM applications WHERE id=\$1$/, { candidate_id: 'C9023', role_id: roleId });
}
function programCreate(roleId = ROLE) {
  fakeDb.whenOne(APP_LOOKUP, { candidate_id: 'C9023', role_id: roleId, candidate_name: 'Candidate Example', candidate_email: 'candidate@example.test', role_title: 'VP - B2B Sales', candidate_resume_link: null });
  fakeDb.when(INSERT_ROUND, p => [{ id: 'IR9100', application_id: p[0], round_name: p[1], round_type: p[2], round_number: p[3], interviewer_emails: p[4], scheduled_date: p[5], interview_mode: p[6], duration_minutes: p[8] }]);
  fakeDb.when(EMAIL_LOOKUP, ALLOWED_EMAILS);
}

beforeAll(async () => { await api.start(); });
afterAll(async () => { await api.stop(); });
beforeEach(() => {
  fakeDb.reset(); invalidateUserAccess();
  setRestrictedRoles([{ id: ROLE, allowed: [ALLOWED_ADMIN.userId, ALLOWED_HR.userId] }]);
  h.createInterviewCalendarEvent.mockReset().mockResolvedValue({ eventId: 'evt-1', eventLink: 'https://calendar.example.test/evt-1' });
  h.sendAssignmentEmail.mockReset().mockResolvedValue(undefined);
  restoreEnv = setEnv({ JWT_SECRET: TEST_JWT_SECRET });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => { restoreEnv(); clearRestrictedRoles(); vi.restoreAllMocks(); });

describe('GET /api/interviews?application_id= — a hidden application answers like an unknown one', () => {
  it.each(NOT_ALLOWED)('%s: the visibility test rides inside the one statement, with the hidden set as a bound parameter', async (_n, who) => {
    fakeDb.when(/FROM interview_rounds/, []);
    const res = await api.get(`/api/interviews?application_id=${APP_ID}`, { as: who });
    expect([res.status, res.body]).toEqual([200, { rounds: [] }]);
    const call = fakeDb.one(/FROM interview_rounds/);
    expect(call.sql).toMatch(/NOT EXISTS \(SELECT 1 FROM applications ha WHERE ha\.id = interview_rounds\.application_id AND COALESCE\(ha\.role_id, ''\) = ANY\(\$2::text\[\]\)\)/);
    expect(call.params).toEqual([APP_ID, [ROLE]]);
  });

  it.each([['super_admin on the list', ALLOWED_ADMIN], ['hr_recruiter on the list', ALLOWED_HR]])('%s: the original statement, byte for byte (nothing hidden)', async (_n, who) => {
    fakeDb.when(/FROM interview_rounds/, [{ id: ROUND_ID }]);
    const res = await api.get(`/api/interviews?application_id=${APP_ID}`, { as: who });
    expect(res.body).toEqual({ rounds: [{ id: ROUND_ID }] });
    expect(fakeDb.one(/FROM interview_rounds/).sql).toBe('SELECT * FROM interview_rounds WHERE application_id=$1 ORDER BY round_number');
  });

  it('with no restricted role at all the original statement runs for everyone', async () => {
    clearRestrictedRoles();
    fakeDb.when(/FROM interview_rounds/, []);
    await api.get(`/api/interviews?application_id=${APP_ID}`, { as: 'leadership' });
    expect(fakeDb.one(/FROM interview_rounds/).sql).toBe('SELECT * FROM interview_rounds WHERE application_id=$1 ORDER BY round_number');
  });

  it('anonymous is still 401 (never a 404)', async () => {
    expect((await api.get(`/api/interviews?application_id=${APP_ID}`, { as: null })).status).toBe(401);
  });
});

describe('PATCH /api/interviews/:id/feedback — hidden role', () => {
  const feedback = (as: Actor, body: Record<string, unknown> = FEEDBACK, id = ROUND_ID) => api.patch(`/api/interviews/${id}/feedback`, { as, body });

  it.each(NOT_ALLOWED)('%s: 404 "Round not found" (the same body as an unknown round), nothing written, on a round with NOBODY listed (the any-persona rule does not apply)', async (_n, who) => {
    programRound({ ...ROUND, interviewer_emails: null });
    const hidden = await feedback(who);
    fakeDb.reset(); programRound(null);
    const unknown = await feedback(who);
    expect([hidden.status, hidden.body]).toEqual([404, { error: 'Round not found' }]);
    expect([hidden.status, hidden.body]).toEqual([unknown.status, unknown.body]);
    expect(h.createInterviewCalendarEvent).not.toHaveBeenCalled();
  });

  it('a hiring_manager who IS the listed interviewer of a hidden role still gets the 404, not the persona rule (no 403, no write)', async () => {
    programRound({ ...ROUND, interviewer_emails: [TEST_USERS.hiring_manager.email] });
    const res = await feedback('hiring_manager');
    expect([res.status, res.body]).toEqual([404, { error: 'Round not found' }]);
    nothingWritten();
  });

  it('a hiring_manager NOT listed gets 404, not 403 (a 403 would confirm the round exists)', async () => {
    programRound({ ...ROUND, interviewer_emails: ['someone.else@example.test'] });
    expect((await feedback('hiring_manager')).status).toBe(404);
    nothingWritten();
  });

  it('an Assignment round of a hidden role is a 404 too, and a non-allowed caller writes nothing', async () => {
    programRound(ASSIGNMENT_ROUND);
    const res = await feedback('leadership', { assignment_outcome: 'Approved for Next Round', score_technical_accuracy: 5 }, 'IR9024');
    expect(res.status).toBe(404);
    nothingWritten();
  });

  it.each([['super_admin on the list', ALLOWED_ADMIN], ['hr_recruiter on the list', ALLOWED_HR]])('%s: sees and writes the round as before', async (_n, who) => {
    programRound({ ...ROUND, interviewer_emails: null });
    fakeDb.whenOne(/^SELECT stage, status, candidate_id, role_id, ai_fit_score FROM applications WHERE id=\$1$/, null);
    const res = await feedback(who);
    expect(res.status).toBe(200);
    expect(fakeDb.find(/^UPDATE interview_rounds SET eval_areas_assessed/)).toHaveLength(1);
    expect(fakeDb.find(ROLE_OF_APP)).toEqual([]);                // an allowed caller pays no extra query
  });

  it('a round on a role that is NOT restricted behaves exactly as before for a non-allowed caller (no extra query)', async () => {
    programRound({ ...ROUND, interviewer_emails: null }, OPEN_ROLE);
    fakeDb.whenOne(/^SELECT stage, status, candidate_id, role_id, ai_fit_score FROM applications WHERE id=\$1$/, null);
    const res = await feedback('hiring_manager');
    expect(res.status).toBe(200);
  });

  it('a role that is hidden is looked up through the application only for a caller who has hidden roles', async () => {
    programRound({ ...ROUND, interviewer_emails: null }, OPEN_ROLE);
    fakeDb.whenOne(/^SELECT stage, status, candidate_id, role_id, ai_fit_score FROM applications WHERE id=\$1$/, null);
    await feedback('hiring_manager');
    expect(fakeDb.find(ROLE_OF_APP)).toHaveLength(1);
  });
});

describe('POST /api/interviews/:id/assignment-send and /assignment-submit — hidden role', () => {
  const SEND = { mail_body_content: 'Please complete the task.', assignment_link: 'https://docs.example.test/task' };
  const send = (as: Actor, body: Record<string, unknown> = SEND, id = 'IR9024') => api.post(`/api/interviews/${id}/assignment-send`, { as, body });
  const submit = (as: Actor, id = 'IR9024') => api.post(`/api/interviews/${id}/assignment-submit`, { as, body: { submission_link: 'https://x.example.test/answer' } });

  it.each([
    ['an HR user who is not on the list', OTHER_HR], ['leadership', 'leadership' as Actor],
  ])('%s: both are the 404 an unknown round gets; nothing is sent or written', async (_n, who) => {
    programRound(ASSIGNMENT_ROUND);
    const a = await send(who);
    const b = await submit(who);
    expect([a.status, a.body, b.status, b.body]).toEqual([404, { error: 'Round not found' }, 404, { error: 'Round not found' }]);
    noSideEffects(); nothingWritten();
  });

  it('a hidden round that is NOT an Assignment round is still a 404, not the 400 that would confirm it exists', async () => {
    programRound({ ...ROUND, id: 'IR9025' });
    expect((await send(OTHER_HR, SEND, 'IR9025')).status).toBe(404);
    expect((await submit(OTHER_HR, 'IR9025')).status).toBe(404);
    nothingWritten();
  });

  it('an allowed caller can retry the send: a cc on the allow-list goes through, one off it is a 400 with nothing sent', async () => {
    programRound(ASSIGNMENT_ROUND);
    fakeDb.whenOne(/^SELECT c\.full_name AS candidate_name, c\.email AS candidate_email, r\.title AS role_title FROM applications a/, { candidate_name: 'Candidate Example', candidate_email: 'candidate@example.test', role_title: 'VP - B2B Sales' });
    fakeDb.when(EMAIL_LOOKUP, ALLOWED_EMAILS);
    const ok = await send(ALLOWED_ADMIN, { ...SEND, cc: [ALLOWED_HR.email.toUpperCase()] });
    expect(ok.status).toBe(200);
    expect(h.sendAssignmentEmail).toHaveBeenCalledTimes(1);
    h.sendAssignmentEmail.mockClear();
    fakeDb.reset(); setRestrictedRoles([{ id: ROLE, allowed: [ALLOWED_ADMIN.userId, ALLOWED_HR.userId] }]);
    programRound(ASSIGNMENT_ROUND); fakeDb.when(EMAIL_LOOKUP, ALLOWED_EMAILS);
    const bad = await send(ALLOWED_ADMIN, { ...SEND, cc: ['lead@example.test'] });
    expect([bad.status, bad.body.error]).toEqual([400, '"lead@example.test" is not on the access list for this role, so it cannot be invited or copied.']);
    noSideEffects(); nothingWritten();
  });
});

describe('POST /api/interviews — hidden role and the allow-list on invitees', () => {
  const STANDARD = { application_id: APP_ID, round_name: 'Round 1', interviewer_emails: [ALLOWED_HR.email], scheduled_date: '2026-12-15T09:30:00.000Z' };
  const ASSIGNMENT = { application_id: APP_ID, round_name: 'Assignment', round_type: 'Assignment', mail_body_content: 'Please complete the task.', assignment_link: 'https://docs.example.test/task' };
  const create = (as: Actor, body: Record<string, unknown>) => api.post('/api/interviews', { as, body });

  it('a non-allowed HR user: 404 "Application not found" (the unknown-application answer) before the round is written, before any Calendar or Gmail call', async () => {
    programCreate();
    const res = await create(OTHER_HR, STANDARD);
    expect([res.status, res.body]).toEqual([404, { error: 'Application not found' }]);
    noSideEffects(); nothingWritten();
    fakeDb.reset(); programCreate(); fakeDb.whenOne(APP_LOOKUP, null);
    const unknown = await create(OTHER_HR, STANDARD);
    expect([unknown.status, unknown.body]).toEqual([res.status, res.body]);
    const asg = await create('leadership', ASSIGNMENT);
    expect(asg.status).toBe(404);
    noSideEffects();
  });

  it('a hiring_manager is 403 as always (a role gate, independent of the id)', async () => {
    programCreate();
    expect((await create('hiring_manager', STANDARD)).status).toBe(403);
    expect(fakeDb.untouched()).toBe(true);
  });

  it('an interviewer who is not on the allow-list is a 400 BEFORE the round is written and before Calendar is called', async () => {
    programCreate();
    const res = await create(ALLOWED_ADMIN, { ...STANDARD, interviewer_emails: [ALLOWED_HR.email, 'outsider@example.test'] });
    expect([res.status, res.body.error]).toEqual([400, '"outsider@example.test" is not on the access list for this role, so it cannot be invited or copied.']);
    noSideEffects(); nothingWritten();
  });

  it('a person on the list but deactivated is not an allowed invitee (the lookup keeps only active users)', async () => {
    programCreate();
    fakeDb.when(EMAIL_LOOKUP, [{ email: ALLOWED_ADMIN.email }]);                 // the other listed user is inactive: the query drops them
    const res = await create(ALLOWED_ADMIN, STANDARD);
    expect(res.status).toBe(400);
    expect(fakeDb.one(EMAIL_LOOKUP).sql).toContain('is_active = true');
    noSideEffects(); nothingWritten();
  });

  it('listed interviewers (any case) are accepted; the invite goes to them and the candidate, and the shared hr@ inbox is NOT copied', async () => {
    programCreate();
    const res = await create(ALLOWED_ADMIN, { ...STANDARD, interviewer_emails: [ALLOWED_HR.email.toUpperCase(), ALLOWED_ADMIN.email] });
    expect(res.status).toBe(201);
    const arg = h.createInterviewCalendarEvent.mock.calls[0][0];
    expect(arg.attendees).toEqual([ALLOWED_HR.email.toUpperCase(), ALLOWED_ADMIN.email, 'candidate@example.test']);
    expect(arg.attendees).not.toContain('hr@digitalpaani.com');
  });

  it('an Assignment round: a cc off the list is a 400 before anything is sent or written; listed ccs are sent', async () => {
    programCreate();
    const bad = await create(ALLOWED_ADMIN, { ...ASSIGNMENT, cc: ['outsider@example.test'] });
    expect(bad.status).toBe(400);
    noSideEffects(); nothingWritten();
    const ok = await create(ALLOWED_ADMIN, { ...ASSIGNMENT, cc: [ALLOWED_HR.email] });
    expect(ok.status).toBe(201);
    expect(h.sendAssignmentEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'candidate@example.test', cc: [ALLOWED_HR.email] }));
  });

  it('a restricted role with an empty allow-list: nobody can be invited (and nobody can see it anyway)', async () => {
    setRestrictedRoles([{ id: ROLE, allowed: [] }]);
    programCreate();
    expect((await create(ALLOWED_ADMIN, STANDARD)).status).toBe(404);          // not listed, so hidden
    noSideEffects();
  });

  it('fails closed when the restricted-roles lookup fails: 503 and nothing happens', async () => {
    programCreate();
    fakeDb.failRestrictedLookup(true);
    invalidateUserAccess();
    const res = await create(ALLOWED_ADMIN, STANDARD);
    expect(res.status).toBe(503);
    noSideEffects(); nothingWritten();
  });

  it('a role that is NOT restricted is unchanged: no allow-list query, hr@ still copied, any interviewer accepted', async () => {
    programCreate(OPEN_ROLE);
    const res = await create('hr_recruiter', { ...STANDARD, interviewer_emails: ['anyone@example.test'] });
    expect(res.status).toBe(201);
    expect(fakeDb.find(EMAIL_LOOKUP)).toEqual([]);
    expect(h.createInterviewCalendarEvent.mock.calls[0][0].attendees).toEqual(['anyone@example.test', 'candidate@example.test', 'hr@digitalpaani.com']);
  });
});

describe('/api/ref-checks — hidden role', () => {
  const REF = { application_id: APP_ID, reference_name: 'Ref', reference_number: '9999999999', relationship: 'Manager', feedback: 'Great' };

  it.each(NOT_ALLOWED)('GET %s: an empty list, like an unknown application, decided inside the one statement', async (_n, who) => {
    fakeDb.when(/FROM ref_checks/, []);
    const res = await api.get(`/api/ref-checks?application_id=${APP_ID}`, { as: who });
    expect([res.status, res.body]).toEqual([200, { ref_checks: [] }]);
    const call = fakeDb.one(/FROM ref_checks/);
    expect(call.sql).toMatch(/NOT EXISTS \(SELECT 1 FROM applications ha WHERE ha\.id = ref_checks\.application_id AND COALESCE\(ha\.role_id, ''\) = ANY\(\$2::text\[\]\)\)/);
    expect(call.params).toEqual([APP_ID, [ROLE]]);
  });

  it('GET by an allowed user: the original statement', async () => {
    fakeDb.when(/FROM ref_checks/, [{ id: 'RC001' }]);
    const res = await api.get(`/api/ref-checks?application_id=${APP_ID}`, { as: ALLOWED_ADMIN });
    expect(res.body).toEqual({ ref_checks: [{ id: 'RC001' }] });
    expect(fakeDb.one(/FROM ref_checks/).sql).toBe('SELECT * FROM ref_checks WHERE application_id=$1 ORDER BY conducted_at DESC');
  });

  it('POST by a non-allowed HR user: 404 "Application not found", nothing written; by a hiring_manager 403 as always', async () => {
    fakeDb.whenOne(/^SELECT id, candidate_id, role_id FROM applications WHERE id=\$1$/, { id: APP_ID, candidate_id: 'C9023', role_id: ROLE });
    const res = await api.post('/api/ref-checks', { as: OTHER_HR, body: REF });
    expect([res.status, res.body]).toEqual([404, { error: 'Application not found' }]);
    nothingWritten();
    expect((await api.post('/api/ref-checks', { as: 'hiring_manager', body: REF })).status).toBe(403);
  });

  it('POST by an allowed user still creates the reference check', async () => {
    fakeDb.whenOne(/^SELECT id, candidate_id, role_id FROM applications WHERE id=\$1$/, { id: APP_ID, candidate_id: 'C9023', role_id: ROLE });
    fakeDb.when(/^INSERT INTO ref_checks/, [{ id: 'RC001' }]);
    const res = await api.post('/api/ref-checks', { as: ALLOWED_HR, body: REF });
    expect(res.status).toBe(201);
  });

  it('PATCH by a non-allowed HR user: the UPDATE carries the visibility test and the hidden set; the (empty) answer is the unknown-id 404', async () => {
    fakeDb.when(/^UPDATE ref_checks/, []);
    const res = await api.patch('/api/ref-checks/RC001', { as: OTHER_HR, body: { feedback: 'changed' } });
    expect([res.status, res.body]).toEqual([404, { error: 'Not found' }]);
    const call = fakeDb.one(/^UPDATE ref_checks/);
    expect(call.sql).toBe("UPDATE ref_checks SET feedback=$1 WHERE id=$2 AND NOT EXISTS (SELECT 1 FROM applications ha WHERE ha.id = ref_checks.application_id AND COALESCE(ha.role_id, '') = ANY($3::text[])) RETURNING *");
    expect(call.params).toEqual(['changed', 'RC001', [ROLE]]);
  });

  it('PATCH by an allowed user: the original UPDATE', async () => {
    fakeDb.when(/^UPDATE ref_checks/, [{ id: 'RC001' }]);
    const res = await api.patch('/api/ref-checks/RC001', { as: ALLOWED_ADMIN, body: { feedback: 'changed' } });
    expect(res.status).toBe(200);
    expect(fakeDb.one(/^UPDATE ref_checks/).sql).toBe('UPDATE ref_checks SET feedback=$1 WHERE id=$2 RETURNING *');
  });

  it('PATCH: a hiring_manager is 403 as always, anonymous 401', async () => {
    expect((await api.patch('/api/ref-checks/RC001', { as: 'hiring_manager', body: { feedback: 'x' } })).status).toBe(403);
    expect((await api.patch('/api/ref-checks/RC001', { as: null, body: { feedback: 'x' } })).status).toBe(401);
  });
});
