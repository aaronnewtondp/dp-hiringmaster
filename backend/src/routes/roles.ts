import { Router, Request, Response } from 'express';
import { query, queryOne, transaction } from '../db/index.js';
import { authenticate, requireHR, isHRTier, canSeeCompForRole, stripRestrictedFields } from '../middleware/auth.js';
import { Role, STAGE_ORDER } from '../types/index.js';
import { generateJdContent, type JdContent } from '../services/jdContent.js';
import { renderLongFormJd } from '../services/pdf/longFormJd.js';
import { renderSocialJd } from '../services/pdf/socialJd.js';
import { renderRoleClosureSummary } from '../services/pdf/roleClosureSummary.js';
import { uploadJdPdf } from '../services/driveService.js';
import { parseRoleFilters, buildRoleFilterSql } from '../utils/roleFilters.js';
import { getCompBenchmark } from '../services/compBenchmark.js';
import { computeAging } from '../utils/aging.js';
import { ALL_BREACH_ACTION_TYPES } from '../jobs/slaChecker.js';
import { isNamedHiringManager, normalizeHiringManagerInput, splitHiringManagerNames } from '../utils/hiringManagers.js';
import { onRoleSaved } from '../services/sourcingPlans.js';
import { hiddenRoleIdsOf, hiddenFragment, sendNotFound } from '../utils/roleAccess.js';

// The values roles.status admits (schema.sql's CHECK; roles.createStatus.test.ts fails if the two drift). Used only to word the 400 for a create body that names a status.
export const ROLE_STATUSES: readonly string[] = ['Draft', 'Under Review', 'Approved', 'Live – Sourcing', 'On Hold', 'Closed – Filled', 'Closed – Cancelled'];

const router = Router();
router.use(authenticate);

// Restricted roles (roles.is_restricted): a role the caller is not on the allow-list of answers EXACTLY what a nonexistent id answers
// (404 'Role not found', never 403/401), on every route with an :id — read, write, JD, edit log, activity, pipeline, comp benchmark,
// closure summary. router.param runs before the route's own middleware and before any handler code, so nothing — no write, no
// Claude call, no Drive upload — happens for a hidden role, and a route added later with an :id is guarded without anyone
// remembering to. authenticate() (router.use above) has already set req.hiddenRoleIds; persona is deliberately not consulted.
// 'filter-options' never reaches this: it is registered before '/:id', so it is not read as a role id.
//
// "Exactly what a nonexistent id answers" includes the persona gate: on a requireHR route a non-HR caller gets 403 for ANY id, existing
// or not, and answering 404 for a hidden one would tell them it exists. So on those routes the real requireHR runs first (403 for a
// non-HR persona, the 404 for HR-tier). `roles.restricted.test.ts` fails if a route with requireHR is missing from this list.
export const HR_ONLY_ID_ROUTES: ReadonlySet<string> = new Set([
  'DELETE /:id',
  'POST /:id/regenerate-jd',
  'POST /:id/rerender-jd',
  'GET /:id/comp-benchmark',
]);
router.param('id', (req: Request, res: Response, next, id: string) => {
  if (!hiddenRoleIdsOf(req).includes(String(id))) { next(); return; }
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  if (HR_ONLY_ID_ROUTES.has(`${method} ${req.route?.path}`)) {
    requireHR(req, res, () => sendNotFound(res, 'role'));
    return;
  }
  sendNotFound(res, 'role');
});

// ─── Helpers ──────────────────────────────────────────────────────────────────
function enrichRole(role: Role) {
  const { days_open, days_overdue, aging_alert } = computeAging(
    role.start_date || null, role.target_closure_date || null, role.priority, role.status
  );
  return { ...role, days_open, days_overdue, aging_alert };
}

// ─── GET /api/roles — list all roles with computed fields ─────────────────────
router.get('/', async (req: Request, res: Response) => {
  const filters = parseRoleFilters(req.query as Record<string, unknown>);
  // Restricted roles the caller may not see are left out of the list AND of its counts (a hidden role is not a row, so it adds nothing
  // to any group). Set directly, not through applyRoleVisibility: that would also lock a Hiring Manager to their own roles, and the
  // Roles page has always listed every role for them.
  const hidden = hiddenRoleIdsOf(req);
  if (hidden.length) filters.hiddenRoleIds = [...hidden];
  const filterFragment = buildRoleFilterSql(filters, 1);

  const sql = `
    SELECT r.*,
      COUNT(DISTINCT a.id) FILTER (WHERE a.status = 'Active') AS active_candidate_count,
      COUNT(DISTINCT a.id) FILTER (
        WHERE a.status = 'Active'
        AND a.stage IN ('Interview Round 1','Interview Round 2',
                         'Assignment Round','Founders Round')
      ) AS shortlisted_count
    FROM roles r
    LEFT JOIN applications a ON a.role_id = r.id
    WHERE 1=1
    ${filterFragment.sql}
    GROUP BY r.id ORDER BY r.priority ASC, r.start_date DESC
  `;

  const roles = await query<Role>(sql, filterFragment.params);

  // ctc_band visible to HR-tier always, and to a Hiring Manager only for
  // the specific role(s) they're assigned to (canSeeCompForRole) — every
  // other role stays stripped for them, same as before this existed.
  const persona = req.user!.persona;
  const result = roles.map(r => {
    const enriched = enrichRole(r);
    const canSeeComp = canSeeCompForRole(persona, req.user!.name, r.hiring_manager_name);
    if (!canSeeComp) {
      const { ctc_band: _ctc, ...safe } = enriched as Role & { ctc_band: string };
      return safe;
    }
    return enriched;
  });

  res.json({ roles: result });
});

// ─── GET /api/roles/filter-options — distinct values for the filter dropdowns ──
// Recruitment Mode and the Role list are genuinely data-driven (whatever the
// requisition form has actually sent, or whichever roles currently exist) —
// Department/Location/Priority/Status are fixed, known enums the frontend
// already hardcodes (Department used to be derived from roles.department,
// but that's noisy test/legacy data, not a reliable proxy for the form's
// real dropdown options — see frontend's DEPARTMENTS const).
// Must be registered before GET /:id so "filter-options" isn't swallowed as
// a role id.
router.get('/filter-options', async (req: Request, res: Response) => {
  // Both queries leave out the restricted roles the caller may not see: a hidden role's title in the Role dropdown, or a
  // Recruitment Mode that only it uses, would reveal it. (No hidden role = no clause and no parameter: the SQL is what it was.)
  const hidden = hiddenRoleIdsOf(req);
  const hiddenParams: unknown[] = hidden.length ? [hidden] : [];
  const [recruitmentModes, roles] = await Promise.all([
    query<{ mode: string }>(
      `SELECT DISTINCT unnest(recruitment_mode) AS mode FROM roles WHERE recruitment_mode IS NOT NULL${hiddenFragment(hidden, 'id', 1)} ORDER BY mode`,
      hiddenParams
    ),
    // Role master filter (Dashboard + Candidates) — every role not in a
    // Closed state, so it stays current automatically as roles are created
    // or closed, with no separate list to maintain.
    // portfolio_analysis_enabled lets the UI offer the portfolio-score filter only where it can match anything;
    // portfolio_review_kind says which review that is (designer portfolio or marketing work samples).
    query<{ id: string; title: string; portfolio_analysis_enabled: boolean; portfolio_review_kind: string }>(
      `SELECT id, title, COALESCE(portfolio_analysis_enabled, false) AS portfolio_analysis_enabled,
              COALESCE(portfolio_review_kind, 'design_portfolio') AS portfolio_review_kind
         FROM roles WHERE status NOT IN ('Closed – Filled','Closed – Cancelled')${hiddenFragment(hidden, 'id', 1)} ORDER BY title`,
      hiddenParams
    ),
  ]);

  res.json({
    recruitment_modes: recruitmentModes.map(r => r.mode),
    roles,
  });
});

// ─── GET /api/roles/:id — single role detail ──────────────────────────────────
router.get('/:id', async (req: Request, res: Response) => {
  const role = await queryOne<Role>('SELECT * FROM roles WHERE id = $1', [req.params.id]);
  if (!role) { res.status(404).json({ error: 'Role not found' }); return; }

  const persona = req.user!.persona;
  const enriched = enrichRole(role);

  if (!canSeeCompForRole(persona, req.user!.name, role.hiring_manager_name)) {
    const { ctc_band: _ctc, ...safe } = enriched as Role & { ctc_band: string };
    res.json({ role: safe }); return;
  }
  res.json({ role: enriched });
});

// ─── POST /api/roles — create new role, or a Hiring Manager's role request ────
// Open to HR-tier (creates the role directly) and to Hiring Manager (submits
// a request — same Draft-status row, same form, just framed as a request on
// the frontend and logged as 'Role Requested' instead of 'Role Created' so
// HR can tell the two apart on the role's own activity timeline). Leadership
// is already HR-tier, so no separate carve-out needed for them.
router.post('/', async (req: Request, res: Response) => {
  const persona = req.user!.persona;
  if (!isHRTier(persona) && persona !== 'hiring_manager') {
    res.status(403).json({ error: 'Only HR, Leadership, or a Hiring Manager can create/request a role' });
    return;
  }

  const {
    title, department, hiring_manager_name, priority, new_or_replacement,
    num_openings, location, employment_type, yoe_required, ctc_band,
    kpi_expectations, job_description, must_have_skills, nice_to_have_skills,
    suggested_interviewers, assignment_required, recruitment_mode,
    additional_remarks, target_closure_date,
    vacancy_reason, qualification_required,
  } = req.body;

  if (!title || !priority) {
    res.status(400).json({ error: 'title and priority are required' });
    return;
  }

  // A new role is ALWAYS a Draft: HR moves it on with PATCH (approval is HR-tier only, even for the role's own Hiring Manager). The body's
  // `status` used to be ignored, so a caller sending "Approved" got a 201 and a Draft and never learned it had not been approved; an unknown
  // value was swallowed the same way. Anything but an absent value or "Draft" is now refused.
  const requestedStatus = req.body.status;
  if (requestedStatus !== undefined && requestedStatus !== null && requestedStatus !== 'Draft') {
    res.status(400).json({
      error: typeof requestedStatus === 'string' && ROLE_STATUSES.includes(requestedStatus)
        ? 'A new role is always created as a Draft; change its status afterwards'
        : 'status is not a valid role status; a new role is always created as a Draft',
    });
    return;
  }

  // The Hiring Manager field may list several people; store it in the canonical "A, B" form.
  let hiringManagerName = hiring_manager_name;
  if (hiring_manager_name !== undefined && hiring_manager_name !== null) {
    const hm = normalizeHiringManagerInput(hiring_manager_name);
    if (!hm.ok) { res.status(400).json({ error: hm.error }); return; }
    hiringManagerName = hm.value;
  }

  // A Hiring Manager can request a role but never sets its own compensation
  // band — same restriction as everywhere else ctc_band is HR/Leadership-only.
  const effectiveCtcBand = isHRTier(persona) ? ctc_band : null;

  // start_date (Open Date) is deliberately never taken from the request body
  // here — it stays NULL until the role is actually approved, at which
  // point PATCH /:id's approval branch sets it to that day automatically.
  // Role age is meant to track "days since approved," not "days since this
  // form was submitted," so a Draft/requested role has no Open Date yet.
  // ID auto-generated by PostgreSQL sequence (seq_role → R001, R002 …)
  const role = await queryOne<Role>(
    `INSERT INTO roles (
      title, department, hiring_manager_name, priority, new_or_replacement,
      num_openings, location, employment_type, yoe_required,
      ctc_band, kpi_expectations, job_description, must_have_skills, nice_to_have_skills,
      suggested_interviewers, assignment_required, recruitment_mode, additional_remarks,
      target_closure_date, vacancy_reason, qualification_required, created_by
    ) VALUES (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22
    ) RETURNING *`,
    [
      title, department, hiringManagerName, priority, new_or_replacement,
      num_openings || 1, location, employment_type, yoe_required,
      effectiveCtcBand, kpi_expectations, job_description, must_have_skills, nice_to_have_skills,
      suggested_interviewers, assignment_required ?? true, recruitment_mode || [],
      additional_remarks, target_closure_date,
      vacancy_reason || [], qualification_required, req.user!.userId,
    ]
  );

  const isRequest = !isHRTier(persona);
  await query(
    `INSERT INTO activity_log (role_id, event_type, event_detail, performed_by, performed_by_name)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      role!.id, isRequest ? 'Role Requested' : 'Role Created',
      `${role!.title} ${isRequest ? 'requested' : 'created'} (${role!.priority})`,
      req.user!.userId, req.user!.name,
    ]
  );

  res.status(201).json({ role: enrichRole(role!) });
});

// ─── DELETE /api/roles/:id — discard a Draft role (HR only) ───────────────────
// Only Draft roles can be discarded — this is the "reject a role request"
// counterpart to approving one (item #24). Anything past Draft may already
// have a JD generated, applications, etc., which a hard delete would corrupt
// or orphan, so this deliberately refuses once a role has moved on.
router.delete('/:id', requireHR, async (req: Request, res: Response) => {
  const role = await queryOne<Role>('SELECT * FROM roles WHERE id = $1', [req.params.id]);
  if (!role) { res.status(404).json({ error: 'Role not found' }); return; }
  if (role.status !== 'Draft') {
    res.status(400).json({ error: 'Only Draft roles can be discarded' });
    return;
  }
  // Defense in depth — status=Draft should already guarantee this, but the
  // applications.role_id FK has no ON DELETE clause of its own (defaults to
  // RESTRICT), so a stray application would otherwise surface as an opaque
  // DB error instead of a clear one.
  const appCount = await queryOne<{ count: string }>('SELECT count(*) FROM applications WHERE role_id=$1', [req.params.id]);
  if (appCount && parseInt(appCount.count, 10) > 0) {
    res.status(400).json({ error: 'This role already has applications and cannot be discarded' });
    return;
  }

  // Logged before the delete, same reasoning as candidates.ts's own
  // pre-delete logging — activity_log.role_id is ON DELETE SET NULL, so the
  // row survives the role's removal (just loses the link), rather than
  // being lost entirely.
  await query(
    `INSERT INTO activity_log (role_id, event_type, event_detail, performed_by, performed_by_name)
     VALUES ($1, 'Role Discarded', $2, $3, $4)`,
    [req.params.id, `${role.title} discarded`, req.user!.userId, req.user!.name]
  );
  await query('DELETE FROM roles WHERE id=$1', [req.params.id]);
  res.json({ success: true });
});

// ─── JD generation — shared by the auto-trigger-on-Approved below and the
// standalone POST /:id/regenerate-jd route. Synchronous (awaited), NOT
// fire-and-forget — see the Vercel serverless async rule in CLAUDE.md.
// Mutates `role` in place with the fresh links/content so a caller building
// an immediate HTTP response doesn't have to re-SELECT it.
type JdGenerationResult = { generated: boolean; error?: string };

// The addresses a restricted role's JD files are shared with: the active users on its allow-list (role_access). Throws on a database
// error (the caller's try/catch turns that into "not generated", so nothing is uploaded).
async function allowListEmails(roleId: string): Promise<string[]> {
  const rows = await query<{ email: string | null }>(
    `SELECT u.email FROM role_access ra JOIN users u ON u.id = ra.user_id WHERE ra.role_id = $1 AND u.is_active = true ORDER BY u.email`,
    [roleId]
  );
  return rows.map(r => r.email).filter((e): e is string => typeof e === 'string' && e.trim() !== '');
}

async function generateAndSaveJd(role: Role): Promise<JdGenerationResult> {
  try {
    // A restricted role's JD files are shared with the allow-listed people ONLY (never the domain-wide reader permission every other
    // JD gets) and carry no role title in their name or, with DRIVE_RESTRICTED_JD_FOLDER_ID set, sit in a folder of their own. Looked
    // up BEFORE the model call or any rendering: with nobody to share it with, or a lookup that fails, nothing is rendered or uploaded (fail closed).
    const restricted = (role as Role & { is_restricted?: boolean }).is_restricted === true;
    let restrictedEmails: string[] | undefined;
    let restrictedFolderId: string | undefined;
    if (restricted) {
      restrictedEmails = await allowListEmails(role.id);
      if (restrictedEmails.length === 0) {
        console.error(`[JD-Gen] ${role.id} is restricted and has no active allow-listed user with an address — not generating`);
        return { generated: false, error: 'JD not generated: this restricted role has no one to share it with' };
      }
      const restrictedFolder = process.env.DRIVE_RESTRICTED_JD_FOLDER_ID?.trim();
      if (restrictedFolder) restrictedFolderId = restrictedFolder;
      else console.warn(`[JD-Gen] DRIVE_RESTRICTED_JD_FOLDER_ID is not set — ${role.id}'s JD goes to the standard folder (shared with the allow-list only, but a person with access to that folder still sees it)`);
    }

    const content = await generateJdContent(role);
    if (!content) {
      console.error(`[JD-Gen] Skipping ${role.id} — content generation failed`);
      return { generated: false, error: 'JD content generation failed' };
    }
    const folderId = process.env.DRIVE_JD_FOLDER_ID;
    if (!folderId) {
      console.error(`[JD-Gen] DRIVE_JD_FOLDER_ID not set — skipping upload for ${role.id}`);
      return { generated: false, error: 'DRIVE_JD_FOLDER_ID not configured' };
    }
    const uploadFolderId = restrictedFolderId ?? folderId;

    const [longFormBuffer, socialBuffer] = await Promise.all([
      renderLongFormJd(role, content),
      renderSocialJd(role, content),
    ]);

    const safeTitle = role.title.replace(/[^a-zA-Z0-9]+/g, '_');
    const longFormName = restricted ? `DP_JD_${role.id}.pdf` : `DP_JD_${role.id}_${safeTitle}.pdf`;
    const socialName = restricted ? `Social_${role.id}.pdf` : `Social_${role.id}_${safeTitle}.pdf`;
    const uploadOptions = restrictedEmails ? { restrictedEmails } : undefined;
    const [longFormUpload, socialUpload] = await Promise.all(
      uploadOptions
        ? [uploadJdPdf(longFormBuffer, longFormName, uploadFolderId, uploadOptions), uploadJdPdf(socialBuffer, socialName, uploadFolderId, uploadOptions)]
        : [uploadJdPdf(longFormBuffer, longFormName, uploadFolderId), uploadJdPdf(socialBuffer, socialName, uploadFolderId)]
    );

    // Only write the links once every step above has succeeded — a partial
    // failure leaves both columns untouched.
    await query(
      'UPDATE roles SET jd_drive_link=$1, social_jd_drive_link=$2, generated_jd_content=$3 WHERE id=$4',
      [longFormUpload.webViewLink, socialUpload.webViewLink, JSON.stringify(content), role.id]
    );
    await query(
      `INSERT INTO activity_log (role_id, event_type, event_detail, performed_by_name)
       VALUES ($1, 'JD Generated', $2, 'System')`,
      [role.id, `Long-form + social JD generated for ${role.title}`]
    );
    console.log(`[JD-Gen] Generated JDs for ${role.id}`);

    role.jd_drive_link = longFormUpload.webViewLink;
    role.social_jd_drive_link = socialUpload.webViewLink;
    role.generated_jd_content = content as unknown as Record<string, unknown>;
    return { generated: true };
  } catch (err) {
    console.error(`[JD-Gen] Generation failed for ${role.id}:`, err);
    return { generated: false, error: 'JD generation failed — will retry automatically the next time this role is approved' };
  }
}

// ─── POST /api/roles/:id/regenerate-jd — force-regenerate an already-
// Approved role's JDs on demand (content edit, layout fix, etc.) — the
// auto-trigger below only ever fires once per role (guarded on the Approved
// *transition* plus !jd_drive_link), by design, so it can't be used to
// refresh an already-generated JD. This route has no such guard: it always
// re-runs generation and overwrites whatever links/content were there
// before. HR-tier only, matching the Approve gate itself.
router.post('/:id/regenerate-jd', requireHR, async (req: Request, res: Response) => {
  const role = await queryOne<Role>('SELECT * FROM roles WHERE id = $1', [req.params.id]);
  if (!role) { res.status(404).json({ error: 'Role not found' }); return; }
  if (role.status !== 'Approved') {
    res.status(400).json({ error: 'Only an Approved role has a JD to regenerate.' });
    return;
  }
  if (role.jd_source === 'manual') {
    res.status(400).json({ error: "This role's long-form JD was manually provided and can't be regenerated — re-run importManualJd.ts with an updated source PDF instead." });
    return;
  }

  const jdGeneration = await generateAndSaveJd(role);
  res.json({ role: enrichRole(role), jdGeneration });
});

// ─── POST /api/roles/:id/rerender-jd — re-render BOTH JD PDFs from the STORED generated_jd_content, with no model call. For a role whose
// content was curated by hand (R0023) or whose layout / apply link changed: regenerate-jd would overwrite the curated content with a fresh
// Claude draft, this never does. Same Drive rules as generation (a restricted role's files are shared with its allow-list only, neutral
// names, restricted folder when configured). Awaited (no fire-and-forget); links are written only after both uploads succeeded.
async function rerenderAndSaveJd(role: Role): Promise<JdGenerationResult> {
  try {
    const content = role.generated_jd_content as unknown as JdContent | null;
    const restricted = (role as Role & { is_restricted?: boolean }).is_restricted === true;
    let restrictedEmails: string[] | undefined;
    let restrictedFolderId: string | undefined;
    if (restricted) {
      restrictedEmails = await allowListEmails(role.id);
      if (restrictedEmails.length === 0) {
        console.error(`[JD-Rerender] ${role.id} is restricted and has no active allow-listed user with an address — not rendering`);
        return { generated: false, error: 'JD not rendered: this restricted role has no one to share it with' };
      }
      const restrictedFolder = process.env.DRIVE_RESTRICTED_JD_FOLDER_ID?.trim();
      if (restrictedFolder) restrictedFolderId = restrictedFolder;
      else console.warn(`[JD-Rerender] DRIVE_RESTRICTED_JD_FOLDER_ID is not set — ${role.id}'s JD goes to the standard folder (shared with the allow-list only)`);
    }
    const folderId = process.env.DRIVE_JD_FOLDER_ID;
    if (!folderId) {
      console.error(`[JD-Rerender] DRIVE_JD_FOLDER_ID not set — skipping upload for ${role.id}`);
      return { generated: false, error: 'DRIVE_JD_FOLDER_ID not configured' };
    }
    const uploadFolderId = restrictedFolderId ?? folderId;
    const [longFormBuffer, socialBuffer] = await Promise.all([renderLongFormJd(role, content!), renderSocialJd(role, content!)]);
    const safeTitle = role.title.replace(/[^a-zA-Z0-9]+/g, '_');
    const longFormName = restricted ? `DP_JD_${role.id}.pdf` : `DP_JD_${role.id}_${safeTitle}.pdf`;
    const socialName = restricted ? `Social_${role.id}.pdf` : `Social_${role.id}_${safeTitle}.pdf`;
    const uploadOptions = restrictedEmails ? { restrictedEmails } : undefined;
    const [longFormUpload, socialUpload] = await Promise.all(
      uploadOptions
        ? [uploadJdPdf(longFormBuffer, longFormName, uploadFolderId, uploadOptions), uploadJdPdf(socialBuffer, socialName, uploadFolderId, uploadOptions)]
        : [uploadJdPdf(longFormBuffer, longFormName, uploadFolderId), uploadJdPdf(socialBuffer, socialName, uploadFolderId)]
    );
    await query('UPDATE roles SET jd_drive_link=$1, social_jd_drive_link=$2 WHERE id=$3', [longFormUpload.webViewLink, socialUpload.webViewLink, role.id]);
    await query(
      `INSERT INTO activity_log (role_id, event_type, event_detail, performed_by_name)
       VALUES ($1, 'JD Generated', $2, 'System')`,
      [role.id, `Long-form + social JD re-rendered from the stored content for ${role.title}`]
    );
    role.jd_drive_link = longFormUpload.webViewLink;
    role.social_jd_drive_link = socialUpload.webViewLink;
    return { generated: true };
  } catch (err) {
    console.error(`[JD-Rerender] Re-render failed for ${role.id}:`, err);
    return { generated: false, error: 'JD re-render failed' };
  }
}

router.post('/:id/rerender-jd', requireHR, async (req: Request, res: Response) => {
  const role = await queryOne<Role>('SELECT * FROM roles WHERE id = $1', [req.params.id]);
  if (!role) { res.status(404).json({ error: 'Role not found' }); return; }
  if (role.status !== 'Approved') {
    res.status(400).json({ error: 'Only an Approved role has a JD to re-render.' });
    return;
  }
  if (role.jd_source === 'manual') {
    res.status(400).json({ error: "This role's long-form JD was manually provided and can't be re-rendered." });
    return;
  }
  const stored = role.generated_jd_content as unknown;
  if (!stored || typeof stored !== 'object' || Array.isArray(stored) || Object.keys(stored).length === 0) {
    res.status(400).json({ error: 'This role has no stored JD content to re-render. Use Regenerate JD instead.' });
    return;
  }
  const jdGeneration = await rerenderAndSaveJd(role);
  res.json({ role: enrichRole(role), jdGeneration });
});

// ─── PATCH /api/roles/:id — update role fields with edit log ─────────────────
router.patch('/:id', async (req: Request, res: Response) => {
  const existing = await queryOne<Role>('SELECT * FROM roles WHERE id = $1', [req.params.id]);
  if (!existing) { res.status(404).json({ error: 'Role not found' }); return; }

  // Approving a role (Draft/Under Review → Approved) is HR-tier only
  // (HR/Admin, Leadership, Super Admin) — a Hiring Manager can no longer
  // approve even their own role (2026-09-01 product decision, tightened
  // from the earlier own-role carve-out). They can still submit a role
  // request and see/edit their own role's other fields is unaffected by
  // this gate — approval specifically now always requires HR-tier.
  const isApprovingThisRole = req.body.status === 'Approved' && existing.status !== 'Approved';

  if (!isHRTier(req.user!.persona)) {
    res.status(403).json({ error: 'HR access required' });
    return;
  }

  // approver_name/approval_date/start_date are never client-settable — set
  // automatically the moment a role is actually approved (item #22): the
  // approver is always the real acting user, never a typed-in name, and the
  // role's Open Date (used for aging calculations) is copied from the
  // approval date rather than entered separately.
  const body: Record<string, unknown> = { ...req.body };
  // Strip unconditionally first — these three must never be settable
  // directly from a client-supplied value, only re-added below when the
  // server itself is the one deciding a real approval just happened.
  delete body.approver_name;
  delete body.approval_date;
  delete body.start_date;
  if (isApprovingThisRole) {
    const today = new Date().toISOString().slice(0, 10);
    body.approver_name  = req.user!.name;
    body.approval_date  = today;
    body.start_date     = today;
  }

  // The Hiring Manager field may list several people; validate it and store the canonical "A, B" form. (A no-op
  // re-save in a different spelling then compares equal below and is not logged as a change.)
  if (body.hiring_manager_name !== undefined) {
    const hm = normalizeHiringManagerInput(body.hiring_manager_name);
    if (!hm.ok) { res.status(400).json({ error: hm.error }); return; }
    body.hiring_manager_name = hm.value;
  }

  const allowedFields = [
    'title','department','hiring_manager_name','priority','status','new_or_replacement',
    'num_openings','location','employment_type','yoe_required',
    'ctc_band','kpi_expectations','job_description','must_have_skills','nice_to_have_skills',
    'suggested_interviewers','assignment_required','recruitment_mode','additional_remarks',
    'target_closure_date','approval_note',
    'jd_drive_link','social_jd_drive_link','whatsapp_forward_link','referral_message_link',
    'approval_summary_link','posting_status','vacancy_reason','qualification_required',
    // Only ever written by the server-side injection above, never taken
    // directly from the request body otherwise.
    'approver_name','approval_date','start_date',
  ];

  const updates: string[] = [];
  const values: unknown[] = [];
  const editLogEntries: Array<{ field: string; old: string; new_val: string }> = [];
  let idx = 1;

  for (const field of allowedFields) {
    if (body[field] !== undefined) {
      const oldVal = String((existing as unknown as Record<string, unknown>)[field] ?? '');
      const newVal = String(body[field]);
      if (oldVal !== newVal) {
        updates.push(`${field} = $${idx++}`);
        values.push(body[field]);
        editLogEntries.push({ field, old: oldVal, new_val: newVal });
      }
    }
  }

  if (updates.length === 0) {
    res.json({ role: enrichRole(existing), message: 'No changes detected' });
    return;
  }

  values.push(req.params.id);
  const updatedRole = await transaction(async (client) => {
    const result = await client.query(
      `UPDATE roles SET ${updates.join(', ')} WHERE id = $${idx} RETURNING *`,
      values
    );

    // 'HM shortlist review' rows are written once, when the candidate is shortlisted, with the field as it was — the SLA
    // sweep never rewrites them (every other Hiring Manager row it re-creates each run). Keep the open ones in step, so a
    // Hiring Manager added to (or removed from) a role gets (or stops getting) the work already waiting on it.
    if (editLogEntries.some(e => e.field === 'hiring_manager_name')) {
      await client.query(
        `UPDATE pending_actions pa SET responsible_person = $1
           FROM applications a
          WHERE a.id = pa.application_id AND a.role_id = $2
            AND pa.resolved = false AND pa.owner_type = 'Hiring Manager' AND pa.action_type = 'HM shortlist review'`,
        [result.rows[0].hiring_manager_name || null, req.params.id]
      );
    }

    // Write edit log entries
    for (const entry of editLogEntries) {
      await client.query(
        `INSERT INTO role_edit_log (role_id, field_name, old_value, new_value, changed_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [req.params.id, entry.field, entry.old, entry.new_val, req.user!.userId]
      );
    }

    // Role activity timeline — mirrors the candidate/application activity
    // log (item #25), narrative rather than field-level (role_edit_log
    // above already covers the granular old→new diff). Status gets its own
    // event since it's the most narratively significant field; every other
    // changed field is summarized into one combined entry so a multi-field
    // edit doesn't flood the timeline with one row per field.
    const statusEntry = editLogEntries.find(e => e.field === 'status');
    if (isApprovingThisRole) {
      // One clean event rather than a generic Status Changed — the
      // auto-populated approver_name/approval_date/start_date changes
      // below are the mechanics of approval, not separately-noteworthy
      // edits, so they're excluded from the "Role Updated" summary too.
      await client.query(
        `INSERT INTO activity_log (role_id, event_type, event_detail, performed_by, performed_by_name)
         VALUES ($1, 'Role Approved', $2, $3, $4)`,
        [req.params.id, `Approved by ${req.user!.name}`, req.user!.userId, req.user!.name]
      );
    } else if (statusEntry) {
      await client.query(
        `INSERT INTO activity_log (role_id, event_type, event_detail, old_value, new_value, performed_by, performed_by_name)
         VALUES ($1, 'Status Changed', $2, $3, $4, $5, $6)`,
        [req.params.id, `Status → ${statusEntry.new_val}`, statusEntry.old, statusEntry.new_val, req.user!.userId, req.user!.name]
      );
    }
    const approvalMechanicsFields = ['status', 'approver_name', 'approval_date', 'start_date'];
    const otherEntries = editLogEntries.filter(e =>
      isApprovingThisRole ? !approvalMechanicsFields.includes(e.field) : e.field !== 'status'
    );
    if (otherEntries.length > 0) {
      await client.query(
        `INSERT INTO activity_log (role_id, event_type, event_detail, performed_by, performed_by_name)
         VALUES ($1, 'Role Updated', $2, $3, $4)`,
        [req.params.id, otherEntries.map(e => `${e.field}: "${e.old}" → "${e.new_val}"`).join('; '), req.user!.userId, req.user!.name]
      );
    }

    return result.rows[0] as Role;
  });

  // Sourcing module: keep the role's sourcing plan in step (seed a draft plan on Approved, pause/resume on On Hold,
  // close on Closed, reconcile channels when Recruitment Mode is edited). The plan is reconciled with the role's CURRENT
  // status on every real save, not with the one hop `existing` → `updatedRole`, so a role that went through several
  // statuses (Closed → On Hold → Approved) can't strand its plan. Runs AFTER commit and BEFORE the slow JD
  // generation below; gated on SOURCING_ENABLED and self-contained (own try/catch, tolerant of missing tables) so it
  // can never fail or delay a role save.
  await onRoleSaved(
    { id: existing.id, status: existing.status, recruitment_mode: (existing as unknown as { recruitment_mode: string[] | null }).recruitment_mode },
    { id: updatedRole.id, status: updatedRole.status, recruitment_mode: (updatedRole as unknown as { recruitment_mode: string[] | null }).recruitment_mode },
    req.user!.userId,
  );

  // Trigger JD generation when a role transitions into Approved —
  // synchronous (awaited), NOT fire-and-forget. This used to run via
  // setImmediate() after the response was already prepared, which works
  // fine on a persistent server but silently never completes on Vercel:
  // serverless function execution can be frozen/terminated as soon as a
  // response is sent, so a setImmediate() callback scheduled afterward has
  // no guarantee of ever running to completion — confirmed in production,
  // where this left jd_drive_link/social_jd_drive_link permanently null
  // with zero error output. Awaiting it here means the PATCH request takes
  // as long as generation actually takes (~20-30s for a real Claude call +
  // 2 PDF renders + 2 Drive uploads) — see vercel.json's maxDuration, raised
  // to accommodate this. Guarded on the transition itself (not just current
  // status) plus !existing.jd_drive_link, so a role PATCHed with status
  // already 'Approved' (e.g. an unrelated field edit) never regenerates.
  // Also skipped outright for jd_source='manual' — that role's long-form JD
  // was authored outside this system and its Drive link/generated_jd_content
  // were set by importManualJd.ts, not this trigger; auto-generation must
  // never overwrite it, even on a role that somehow reaches Approved with no
  // jd_drive_link yet (e.g. the manual JD import happens after approval).
  let jdGeneration: JdGenerationResult | undefined;
  if (updatedRole.status === 'Approved' && existing.status !== 'Approved' && !existing.jd_drive_link && existing.jd_source !== 'manual') {
    jdGeneration = await generateAndSaveJd(updatedRole);
  }

  const canSeeComp = canSeeCompForRole(req.user!.persona, req.user!.name, updatedRole.hiring_manager_name);
  const safeUpdated = canSeeComp
    ? enrichRole(updatedRole)
    : (() => { const { ctc_band: _ctc, ...safe } = enrichRole(updatedRole) as Role & { ctc_band: string }; return safe; })();

  // A name that matches no active user gets no Hiring Manager access (it is matched against users.name) and nothing else
  // would say so — a typo in a second name is otherwise invisible. Informational: the save has already happened.
  let unmatched_hiring_managers: string[] | undefined;
  if (editLogEntries.some(e => e.field === 'hiring_manager_name')) {
    try {
      const users = await query<{ name: string }>(`SELECT name FROM users WHERE is_active = true`);
      unmatched_hiring_managers = splitHiringManagerNames(updatedRole.hiring_manager_name)
        .filter(n => !users.some(u => isNamedHiringManager(u.name, n)));
    } catch (err) {
      console.error('[roles] could not check Hiring Manager names against users:', err);
    }
  }
  res.json({ role: safeUpdated, jdGeneration, unmatched_hiring_managers });
});

// ─── GET /api/roles/:id/edit-log ──────────────────────────────────────────────
router.get('/:id/edit-log', async (req: Request, res: Response) => {
  const role = await queryOne<{ hiring_manager_name: string | null }>('SELECT hiring_manager_name FROM roles WHERE id=$1', [req.params.id]);
  // A role that does not exist is a 404 like on every other :id route (it used to answer an empty list, which would now tell a
  // restricted role's 404 apart from a missing id).
  if (!role) { sendNotFound(res, 'role'); return; }
  const canSeeComp = canSeeCompForRole(req.user!.persona, req.user!.name, role.hiring_manager_name);

  const logs = await query(
    `SELECT el.*, u.name AS changed_by_name
     FROM role_edit_log el
     LEFT JOIN users u ON u.id = el.changed_by
     WHERE el.role_id = $1
     ORDER BY el.changed_at DESC`,
    [req.params.id]
  );
  // A row logging a ctc_band edit carries the plaintext old/new value —
  // excluded entirely (not just redacted in place) for anyone who can't see
  // this role's comp, same rule as everywhere else in this file.
  const safeLogs = canSeeComp ? logs : logs.filter((l: unknown) => (l as { field_name?: string }).field_name !== 'ctc_band');
  res.json({ logs: safeLogs });
});

// ─── GET /api/roles/:id/activity — role-level activity timeline ──────────────
// Role-level events only (Role Created/Updated/Approved, JD Generated) — NOT
// every candidate's stage/status history against this role, which also sets
// role_id on its own activity_log rows (applications.ts's logActivity) but
// belongs to that candidate's own timeline, not this one.
router.get('/:id/activity', async (req: Request, res: Response) => {
  const role = await queryOne<{ hiring_manager_name: string | null }>('SELECT hiring_manager_name FROM roles WHERE id=$1', [req.params.id]);
  // A role that does not exist is a 404 like on every other :id route (it used to answer an empty list, which would now tell a
  // restricted role's 404 apart from a missing id).
  if (!role) { sendNotFound(res, 'role'); return; }
  const canSeeComp = canSeeCompForRole(req.user!.persona, req.user!.name, role.hiring_manager_name);

  const log = await query(
    // COALESCE, not a bare override: al.* already carries the row's own
    // performed_by_name (set at insert time for system-attributed events
    // like ingested-role creation or JD generation, where performed_by
    // itself is NULL). A bare "u.name AS performed_by_name" would have the
    // LEFT JOIN's NULL (no user matches a NULL performed_by) silently
    // clobber that stored 'System' value instead of just filling in the
    // live name for rows that do have a real performed_by.
    `SELECT al.*, COALESCE(u.name, al.performed_by_name) AS performed_by_name
     FROM activity_log al
     LEFT JOIN users u ON u.id = al.performed_by
     WHERE al.role_id = $1 AND al.application_id IS NULL AND al.candidate_id IS NULL
     ORDER BY al.created_at DESC`,
    [req.params.id]
  );
  // A 'Role Updated' event's event_detail is a free-text summary that can
  // bundle a ctc_band change together with unrelated field changes in one
  // string (e.g. "ctc_band: "18-24 LPA" → "20-26 LPA"; location: "Pune" →
  // "Gurgaon""), so the whole entry can't just be dropped — only the
  // ctc_band segment is stripped out of the text for anyone who can't see
  // this role's comp, leaving any other bundled field changes visible.
  const safeLog = canSeeComp ? log : log.map((l: unknown) => {
    const entry = l as { event_detail?: string };
    if (!entry.event_detail || !entry.event_detail.includes('ctc_band:')) return l;
    const redacted = entry.event_detail
      .split('; ')
      .filter(part => !part.trim().startsWith('ctc_band:'))
      .join('; ');
    return { ...entry, event_detail: redacted || '(compensation change — details hidden)' };
  });
  res.json({ activity: safeLog });
});

// ─── GET /api/roles/:id/pipeline — applications grouped by stage ──────────────
router.get('/:id/pipeline', async (req: Request, res: Response) => {
  const role = await queryOne<{ hiring_manager_name: string | null }>('SELECT hiring_manager_name FROM roles WHERE id=$1', [req.params.id]);
  // A role that does not exist is a 404 like on every other :id route (it used to answer an empty list, which would now tell a
  // restricted role's 404 apart from a missing id).
  if (!role) { sendNotFound(res, 'role'); return; }
  const canSeeComp = canSeeCompForRole(req.user!.persona, req.user!.name, role.hiring_manager_name);

  const apps = await query(
    `SELECT a.*, c.full_name AS candidate_name, c.email, ag.name AS agency_name
     FROM applications a
     JOIN candidates c ON c.id = a.candidate_id
     LEFT JOIN agencies ag ON ag.id = a.agency_id
     WHERE a.role_id = $1 AND a.status = 'Active'
     ORDER BY a.ai_fit_score DESC NULLS LAST`,
    [req.params.id]
  );

  // This route never stripped restricted fields before — every non-HR
  // persona (and, before today, every Hiring Manager regardless of which
  // role they were even looking at) got internal_risk_notes/agency_fee_
  // estimate/offer_ctc_fixed/offer_ctc_variable/hr_comp_alignment/CTC
  // figures unfiltered. Single check up front since this route is already
  // scoped to one role.
  const safeApps = apps.map(a => stripRestrictedFields(a as Record<string, unknown>, req.user!.persona, canSeeComp));

  // Group by stage
  const byStage: Record<string, unknown[]> = {};
  for (const app of safeApps) {
    const stage = (app as Record<string,unknown>).stage as string;
    if (!byStage[stage]) byStage[stage] = [];
    byStage[stage].push(app);
  }

  res.json({ pipeline: byStage, total: safeApps.length });
});

// ─── GET /api/roles/:id/comp-benchmark — internal comp benchmarking ───────────
// Item #26 (corrected: role-specific, not tied to any one candidate) —
// HR/Admin only, matches ctc_band's own visibility restriction. comp_benchmarks
// is checked first as grounding data; Claude's general market knowledge is
// only used as a fallback when no internal row exists for this role — see
// compBenchmark.ts for the exact ordering.
router.get('/:id/comp-benchmark', requireHR, async (req: Request, res: Response) => {
  const role = await queryOne<Role>('SELECT * FROM roles WHERE id = $1', [req.params.id]);
  if (!role) { res.status(404).json({ error: 'Role not found' }); return; }

  try {
    const benchmark = await getCompBenchmark(role);
    res.json({ benchmark });
  } catch (err) {
    console.error('[CompBenchmark] Failed for role', req.params.id, err);
    res.status(500).json({ error: 'Compensation benchmarking failed — please try again' });
  }
});

// ─── GET /api/roles/:id/closure-summary.pdf — 1-page retrospective PDF ───────
// CEO directive (2026-08-29): only available once a role is actually closed
// (Filled or Cancelled) — the button that hits this is hidden until then on
// the frontend, and enforced here too so the link itself can't be shared/
// reused before that. Metrics cover ALL candidates ever linked to this role
// (not just Active — a retrospective needs the full history), unlike the
// live Dashboard's own per-role metrics which are Active-scoped by design.
// Visible to HR-tier always, and to the role's own Hiring Manager — same
// ownership rule as compensation visibility (canSeeCompForRole), reused here
// as a general "can manage/review this role" check rather than introducing
// a second, differently-named ownership gate for the same underlying rule.
const CLOSED_STATUSES = ['Closed – Filled', 'Closed – Cancelled'];

// Every action_type a retrospective should count as a genuine candidate-flow
// SLA breach — same definition the Dashboard KPI and Hiring Funnel Snapshot
// use (slaChecker.ts's ALL_BREACH_ACTION_TYPES), so a closure summary can
// never disagree with what those surfaces called a breach while the role
// was still open. Deliberately excludes 'Role aging alert' (that's about
// the role sitting open too long, already covered by Days to close above,
// and dashboard.ts's own test suite establishes it never belongs alongside
// candidate breach types) and 'Compensation change flag' (a comp-admin
// concern, not a candidate-flow SLA issue) — both already excluded by
// ALL_BREACH_ACTION_TYPES itself.
const CLOSURE_BREACH_TYPES = ALL_BREACH_ACTION_TYPES;

router.get('/:id/closure-summary.pdf', async (req: Request, res: Response) => {
  const role = await queryOne<Role>('SELECT * FROM roles WHERE id = $1', [req.params.id]);
  if (!role) { res.status(404).json({ error: 'Role not found' }); return; }

  if (!canSeeCompForRole(req.user!.persona, req.user!.name, role.hiring_manager_name)) {
    res.status(403).json({ error: 'HR access required, or you must be this role\'s assigned Hiring Manager' });
    return;
  }
  if (!CLOSED_STATUSES.includes(role.status)) {
    res.status(400).json({ error: 'A closure summary is only available once a role is Closed – Filled or Closed – Cancelled' });
    return;
  }

  const [closedAtRow, funnelRows, outcomeRow, breachRows, sourceRows, velocityRows, timeToFillRow] = await Promise.all([
    // Most recent transition INTO a closed status — a role can in principle
    // be reopened and re-closed (seen elsewhere this session), so this is
    // "when it most recently closed," not "when it first ever did."
    queryOne<{ created_at: string }>(
      `SELECT created_at FROM activity_log
       WHERE role_id=$1 AND event_type='Status Changed' AND new_value = ANY($2::text[])
       ORDER BY created_at DESC LIMIT 1`,
      [req.params.id, CLOSED_STATUSES]
    ),
    query<{ stage: string; status: string; count: string }>(
      `SELECT stage, status, COUNT(*) as count FROM applications WHERE role_id=$1 GROUP BY stage, status`,
      [req.params.id]
    ),
    queryOne<{ total: string; active: string; joined: string; rejected: string; withdrawn: string; hold_for_future: string }>(
      `SELECT COUNT(*) AS total,
              COUNT(*) FILTER (WHERE status='Active') AS active,
              COUNT(*) FILTER (WHERE status='Joined') AS joined,
              COUNT(*) FILTER (WHERE status='Rejected') AS rejected,
              COUNT(*) FILTER (WHERE status='Withdrawn') AS withdrawn,
              COUNT(*) FILTER (WHERE status='Hold for Future') AS hold_for_future
       FROM applications WHERE role_id=$1`,
      [req.params.id]
    ),
    query<{ action_type: string; count: string }>(
      `SELECT pa.action_type, COUNT(*) as count
       FROM pending_actions pa
       WHERE pa.action_type = ANY($2::text[])
         AND (pa.role_id=$1 OR pa.application_id IN (SELECT id FROM applications WHERE role_id=$1))
       GROUP BY pa.action_type ORDER BY count DESC`,
      [req.params.id, CLOSURE_BREACH_TYPES]
    ),
    // Grouped by candidates.source, not the retired applications.source_channel
    // — see the matching comment in dashboard.ts's own Source Quality query
    // for why (2026-08-24, commit 2092a54). Aliased back to source_channel
    // so renderRoleClosureSummary's ClosureSummaryData shape stays unchanged.
    query<{ source_channel: string; n: string; engaged: string; hired: string }>(
      `SELECT c.source AS source_channel, COUNT(*) AS n,
              COUNT(*) FILTER (WHERE a.stage <> 'Applied and Screened') AS engaged,
              COUNT(*) FILTER (WHERE a.stage = 'Joined') AS hired
       FROM applications a
       JOIN candidates c ON c.id = a.candidate_id
       WHERE a.role_id=$1 AND c.source IS NOT NULL AND c.source <> ''
       GROUP BY c.source ORDER BY n DESC`,
      [req.params.id]
    ),
    query<{ stage: string; count: string }>(
      `SELECT stage, COUNT(*) as count FROM applications WHERE role_id=$1 GROUP BY stage`,
      [req.params.id]
    ),
    queryOne<{ avg_days: string | null }>(
      `SELECT AVG(offer_accepted_date - start_date) as avg_days FROM applications a
       JOIN roles r ON r.id = a.role_id
       WHERE a.role_id=$1 AND a.offer_accepted_date IS NOT NULL AND r.start_date IS NOT NULL`,
      [req.params.id]
    ),
  ]);

  const closedDate = closedAtRow?.created_at || null;
  const daysToClose = role.start_date && closedDate
    ? Math.floor((new Date(closedDate).getTime() - new Date(role.start_date).getTime()) / 86400000)
    : null;

  type FunnelCounts = { active: number; joined: number; rejected: number; withdrawn: number; hold_for_future: number };
  const funnelByStage: Record<string, FunnelCounts> = {};
  for (const stage of STAGE_ORDER) funnelByStage[stage] = { active: 0, joined: 0, rejected: 0, withdrawn: 0, hold_for_future: 0 };
  for (const row of funnelRows) {
    const bucket = funnelByStage[row.stage];
    if (!bucket) continue;
    const n = parseInt(row.count);
    if (row.status === 'Active') bucket.active = n;
    else if (row.status === 'Joined') bucket.joined = n;
    else if (row.status === 'Rejected') bucket.rejected = n;
    else if (row.status === 'Withdrawn') bucket.withdrawn = n;
    else if (row.status === 'Hold for Future') bucket.hold_for_future = n;
  }

  const FIRST_INTERVIEW_IDX = STAGE_ORDER.indexOf('Interview Round 1');
  const FIRST_OFFER_IDX = STAGE_ORDER.indexOf('Offer Released');
  let interviewedCount = 0, offeredCount = 0;
  for (const row of velocityRows) {
    const idx = STAGE_ORDER.indexOf(row.stage);
    if (idx < 0) continue;
    const n = parseInt(row.count);
    if (idx >= FIRST_INTERVIEW_IDX) interviewedCount += n;
    if (idx >= FIRST_OFFER_IDX) offeredCount += n;
  }

  const rejectedByStage = STAGE_ORDER.map(stage => ({ stage, count: funnelByStage[stage].rejected }))
    .filter(s => s.count > 0).sort((a, b) => b.count - a.count)[0];

  const slaByType = breachRows.map(r => ({ type: r.action_type, count: parseInt(r.count) }));

  try {
    const pdfBuffer = await renderRoleClosureSummary({
      role: {
        id: role.id, title: role.title, department: role.department || null,
        hiring_manager_name: role.hiring_manager_name || null, priority: role.priority,
        location: role.location || null, employment_type: role.employment_type || null,
        status: role.status, start_date: role.start_date || null,
        target_closure_date: role.target_closure_date || null,
        closed_date: closedDate, days_to_close: daysToClose, num_openings: role.num_openings,
      },
      totalApplications: parseInt(outcomeRow?.total || '0'),
      outcomes: {
        active: parseInt(outcomeRow?.active || '0'), joined: parseInt(outcomeRow?.joined || '0'),
        rejected: parseInt(outcomeRow?.rejected || '0'), withdrawn: parseInt(outcomeRow?.withdrawn || '0'),
        hold_for_future: parseInt(outcomeRow?.hold_for_future || '0'),
      },
      funnel: STAGE_ORDER.map(stage => ({ stage, ...funnelByStage[stage] })),
      slaBreaches: { total: slaByType.reduce((s, t) => s + t.count, 0), byType: slaByType },
      sourceQuality: sourceRows.map(r => {
        const n = parseInt(r.n);
        return {
          source_channel: r.source_channel, n,
          pass_rate: n > 0 ? Math.round((parseInt(r.engaged) / n) * 1000) / 10 : 0,
          hire_rate: n > 0 ? Math.round((parseInt(r.hired) / n) * 1000) / 10 : 0,
        };
      }),
      velocity: {
        interview_to_offer_ratio: interviewedCount > 0 ? Math.round((offeredCount / interviewedCount) * 1000) / 10 : null,
        biggest_drop_off: rejectedByStage || null,
      },
      timeToFillDays: timeToFillRow?.avg_days != null ? Math.round(Number(timeToFillRow.avg_days) * 10) / 10 : null,
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${role.id}-closure-summary.pdf"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('[ClosureSummary] Failed for role', req.params.id, err);
    res.status(500).json({ error: 'Failed to generate closure summary PDF' });
  }
});

export default router;
