import { Router, Request, Response } from 'express';
import { authenticate, requireHR } from '../middleware/auth.js';
import { rerunRoleScreening } from '../services/roleScreening/run.js';
import { hiddenRoleIdsOf } from '../utils/roleAccess.js';

// Mounted at /api/applications, ahead of applicationsRouter (per-route auth, like portfolioRouter).
const router = Router();

// POST — HR re-runs the role-specific screening (answer key + not-hiring check) for one application. Only for a role with a screening profile.
// A hidden (restricted) role answers the SAME 404 as an unknown id, decided inside rerunRoleScreening before any role/candidate read, Drive fetch or model call.
router.post('/:id/role-screening', authenticate, requireHR, async (req: Request, res: Response) => {
  const r = await rerunRoleScreening(String(req.params.id), { hiddenRoleIds: hiddenRoleIdsOf(req) });
  if (!r.ok) { res.status(r.code).json({ error: r.error }); return; }
  res.json({ ...r.summary, role_screening: r.role_screening });
});

export default router;
