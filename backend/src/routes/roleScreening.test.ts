import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';

// POST /api/applications/:id/role-screening: the thin route over rerunRoleScreening. Auth is stubbed (the real gate, the 404 for a hidden role and the
// 403 for a Hiring Manager are pinned by routes.authMatrix.test.ts and routes.roleVisibility.test.ts); the service is mocked, its guards are in
// services/roleScreening/run.test.ts.
const rerun = vi.fn();
vi.mock('../services/roleScreening/run.js', () => ({ rerunRoleScreening: (...a: unknown[]) => rerun(...a) }));
let hidden: string[] | undefined;
vi.mock('../middleware/auth.js', () => ({
  authenticate: (req: { hiddenRoleIds?: string[] }, _res: unknown, next: () => void) => { req.hiddenRoleIds = hidden; next(); },
  requireHR: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import router from './roleScreening.js';

let server: http.Server;
let base: string;
beforeAll(async () => {
  const api = express(); api.use(express.json()); api.use('/api/applications', router);
  server = http.createServer(api);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>(r => server.close(() => r())); });
beforeEach(() => { rerun.mockReset(); hidden = undefined; });

const post = (id: string) => fetch(`${base}/api/applications/${id}/role-screening`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });

describe('POST /:id/role-screening', () => {
  it('answers 200 with the creation hook\'s summary plus the stored result', async () => {
    rerun.mockResolvedValue({ ok: true, summary: { status: 'completed', hrScreenResult: 'pass_to_mansi', base: 8, adjustment: 0, final: 8 }, role_screening: { status: 'completed' } });
    const res = await post('A1');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'completed', hrScreenResult: 'pass_to_mansi', base: 8, adjustment: 0, final: 8, role_screening: { status: 'completed' } });
    expect(rerun).toHaveBeenCalledWith('A1', { hiddenRoleIds: [] });
  });
  it('hands the caller\'s hidden role ids to the service', async () => {
    hidden = ['R0023'];
    rerun.mockResolvedValue({ ok: false, code: 404, error: 'Application not found' });
    await post('A1');
    expect(rerun).toHaveBeenCalledWith('A1', { hiddenRoleIds: ['R0023'] });
  });
  it.each([[404, 'Application not found'], [400, 'Role screening is not enabled for this role'], [409, 'A role screening is already running'], [502, 'The resume could not be read right now']])(
    'a refusal keeps its status code and message: %s', async (code, error) => {
      rerun.mockResolvedValue({ ok: false, code, error });
      const res = await post('A1');
      expect(res.status).toBe(code);
      expect(await res.json()).toEqual({ error });
    });
});
