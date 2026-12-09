import { Router, Request, Response } from 'express';
import { query, queryOne, transaction } from '../db/index.js';
import { authenticate, requireHR } from '../middleware/auth.js';
import { hiddenRoleIdsOf } from '../utils/roleAccess.js';

const router = Router();
router.use(authenticate, requireHR);

// A "hire" is counted off the CANDIDATE's own sourced_by_agency_id (Identity
// section's Source = Agency, item added for the agency revamp) — not
// applications.agency_id, a separate, older application-level field that
// never had a working UI to actually set it. Counted per distinct candidate
// (not per application) so a candidate with two applications that both
// reached Offer Accepted+ doesn't count twice, and gated on Offer Accepted
// or Joined specifically — Offer Released isn't a hire yet, the offer could
// still fall through.
//
// Restricted roles (roles.is_restricted): total_submitted and total_hired are AGGREGATES over applications, so a restricted role's
// applications must not be counted for a caller who may not see that role (otherwise an agency's totals would reveal that a
// submission or a hire exists on it). `hiddenParam` is the 1-based position of the caller's req.hiddenRoleIds (text[]) among the
// statement's parameters, or null when nothing is hidden (then the SQL is exactly what it was). NULL-safe: an application with
// no role stays counted.
const hiddenApp = (alias: string, hiddenParam: number | null) =>
  hiddenParam === null ? '' : ` AND COALESCE(${alias}.role_id, '') <> ALL($${hiddenParam}::text[])`;

const totalHiredSubquery = (hiddenParam: number | null) => `(
       SELECT COUNT(DISTINCT c.id) FROM candidates c
       WHERE c.sourced_by_agency_id = a.id
         AND EXISTS (
           SELECT 1 FROM applications app2
           WHERE app2.candidate_id = c.id AND app2.stage IN ('Offer Accepted','Joined')${hiddenApp('app2', hiddenParam)}
         )
     )`;

router.get('/', async (req: Request, res: Response) => {
  const hidden = hiddenRoleIdsOf(req);
  const hp = hidden.length ? 1 : null;
  const agencies = await query(
    `SELECT a.*,
       COUNT(DISTINCT app.id) FILTER (WHERE app.status NOT IN ('Rejected','Withdrawn')) AS total_submitted,
       ${totalHiredSubquery(hp)} AS total_hired
     FROM agencies a
     LEFT JOIN applications app ON app.agency_id = a.id${hiddenApp('app', hp)}
     GROUP BY a.id
     ORDER BY a.name`,
    hidden.length ? [hidden] : []
  );
  res.json({ agencies });
});

router.get('/:id', async (req: Request, res: Response) => {
  const hidden = hiddenRoleIdsOf(req);
  const hp = hidden.length ? 2 : null;
  const agency = await queryOne(
    `SELECT a.*,
       COUNT(DISTINCT app.id) FILTER (WHERE app.status NOT IN ('Rejected','Withdrawn')) AS total_submitted,
       ${totalHiredSubquery(hp)} AS total_hired
     FROM agencies a
     LEFT JOIN applications app ON app.agency_id = a.id${hiddenApp('app', hp)}
     WHERE a.id = $1
     GROUP BY a.id`,
    hidden.length ? [req.params.id, hidden] : [req.params.id]
  );
  if (!agency) { res.status(404).json({ error: 'Agency not found' }); return; }
  res.json({ agency });
});

router.post('/', async (req: Request, res: Response) => {
  const {
    name, contact_name, contact_email, contact_phone, contract_status,
    tier1_band, tier1_rate, tier2_band, tier2_rate, tier3_band, tier3_rate,
    replacement_guarantee_days, specialisations, agreement_drive_link, notes,
  } = req.body;
  if (!name) { res.status(400).json({ error: 'name required' }); return; }
  const agency = await queryOne(
    `INSERT INTO agencies (name,contact_name,contact_email,contact_phone,contract_status,
       tier1_band,tier1_rate,tier2_band,tier2_rate,tier3_band,tier3_rate,
       replacement_guarantee_days,specialisations,agreement_drive_link,notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
    [name,contact_name,contact_email,contact_phone,contract_status||'Active',
     tier1_band,tier1_rate,tier2_band,tier2_rate,tier3_band,tier3_rate,
     replacement_guarantee_days||60,specialisations,agreement_drive_link,notes]
  );
  res.status(201).json({ agency });
});

router.patch('/:id', async (req: Request, res: Response) => {
  const existing = await queryOne<Record<string, unknown>>('SELECT * FROM agencies WHERE id=$1', [req.params.id]);
  if (!existing) { res.status(404).json({ error: 'Not found' }); return; }

  const allowedFields = ['name','contact_name','contact_email','contact_phone','contract_status',
    'tier1_band','tier1_rate','tier2_band','tier2_rate','tier3_band','tier3_rate',
    'replacement_guarantee_days','specialisations','agreement_drive_link','notes',
    'ctc_definition','market_positioning',
    'replacement_triggers','replacement_exclusions','replacement_remedy','replacement_conditions',
    'billing_invoice_trigger','billing_invoice_raised','billing_payment_due',
    'billing_effective_window','billing_late_penalty'];

  const updates: string[] = [];
  const values: unknown[] = [];
  const editLogEntries: Array<{ field: string; old: string; new_val: string }> = [];
  let idx = 1;

  for (const field of allowedFields) {
    if (req.body[field] !== undefined) {
      const oldVal = String(existing[field] ?? '');
      const newVal = String(req.body[field]);
      if (oldVal !== newVal) {
        updates.push(`${field}=$${idx++}`);
        values.push(req.body[field]);
        editLogEntries.push({ field, old: oldVal, new_val: newVal });
      }
    }
  }

  if (updates.length === 0) {
    res.json({ agency: existing, message: 'No changes detected' });
    return;
  }

  values.push(req.params.id);
  const agency = await transaction(async (client) => {
    const result = await client.query(
      `UPDATE agencies SET ${updates.join(',')} WHERE id=$${idx} RETURNING *`,
      values
    );

    for (const entry of editLogEntries) {
      await client.query(
        `INSERT INTO agency_edit_log (agency_id, field_name, old_value, new_value, changed_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [req.params.id, entry.field, entry.old, entry.new_val, req.user!.userId]
      );
    }

    return result.rows[0];
  });

  res.json({ agency });
});

// ─── GET /api/agencies/:id/edit-log ────────────────────────────────────────────
router.get('/:id/edit-log', async (req: Request, res: Response) => {
  const logs = await query(
    `SELECT el.*, u.name AS changed_by_name
     FROM agency_edit_log el
     LEFT JOIN users u ON u.id = el.changed_by
     WHERE el.agency_id = $1
     ORDER BY el.changed_at DESC`,
    [req.params.id]
  );
  res.json({ logs });
});

export default router;
