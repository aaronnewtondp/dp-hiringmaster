-- DigitalPaani HMS — PostgreSQL Schema (corrected order)
-- sequences → users → roles → candidates → agencies → assignment_repo → applications → interview_rounds → ...

BEGIN;

-- ─── Extensions ─────────────────────────────────────────────────────────────
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ─── Sequences (MUST come before any table that uses them in a DEFAULT) ──────
CREATE SEQUENCE IF NOT EXISTS seq_role        START 8  INCREMENT 1;
CREATE SEQUENCE IF NOT EXISTS seq_candidate   START 1  INCREMENT 1;
CREATE SEQUENCE IF NOT EXISTS seq_application START 1  INCREMENT 1;
CREATE SEQUENCE IF NOT EXISTS seq_interview   START 1  INCREMENT 1;
CREATE SEQUENCE IF NOT EXISTS seq_agency      START 16 INCREMENT 1;
CREATE SEQUENCE IF NOT EXISTS seq_assignment  START 5  INCREMENT 1;
CREATE SEQUENCE IF NOT EXISTS seq_refcheck    START 1  INCREMENT 1;
CREATE SEQUENCE IF NOT EXISTS seq_eval_question  START 1 INCREMENT 1;
CREATE SEQUENCE IF NOT EXISTS seq_comp_benchmark START 1 INCREMENT 1;

-- ─── Users ───────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name           TEXT NOT NULL,
  email          TEXT UNIQUE NOT NULL,
  password_hash  TEXT,
  google_id      TEXT UNIQUE,
  avatar_url     TEXT,
  auth_provider  TEXT NOT NULL DEFAULT 'password' CHECK (auth_provider IN ('password','google','both')),
  persona        TEXT NOT NULL CHECK (persona IN ('hr_recruiter','hiring_manager','leadership')),
  department     TEXT,
  is_active      BOOLEAN NOT NULL DEFAULT true,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login     TIMESTAMPTZ
);

-- ─── Roles ───────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS roles (
  id                       TEXT PRIMARY KEY DEFAULT 'R' || LPAD(nextval('seq_role')::TEXT, 3, '0'),
  title                    TEXT NOT NULL,
  department               TEXT,
  hiring_manager_name      TEXT,
  priority                 TEXT NOT NULL DEFAULT 'P1' CHECK (priority IN ('P0','P1','P2','P3')),
  status                   TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN (
                             'Draft','Under Review','Approved','Live – Sourcing','On Hold',
                             'Closed – Filled','Closed – Cancelled')),
  new_replacement          TEXT CHECK (new_replacement IN ('New Position','Replacement')),
  replacement_reason       TEXT,
  num_openings             INTEGER NOT NULL DEFAULT 1,
  location                 TEXT,
  employment_type          TEXT,
  yoe_required             TEXT,
  ctc_band                 TEXT,
  kpi_expectations         TEXT,
  job_description          TEXT,
  must_have_skills         TEXT,
  nice_to_have_skills      TEXT,
  suggested_interviewers   TEXT,
  assignment_required      BOOLEAN NOT NULL DEFAULT false,
  recruitment_mode         TEXT[],
  additional_remarks       TEXT,
  start_date               DATE,
  target_closure_date      DATE,
  approver_name            TEXT,
  approval_date            DATE,
  approval_note            TEXT,
  jd_drive_link            TEXT,
  social_jd_drive_link     TEXT,
  generated_jd_content     JSONB,
  -- 'manual' = long-form JD authored outside this system (imported via
  -- src/scripts/importManualJd.ts) — roles.ts's auto-generate-on-Approve
  -- trigger and POST /:id/regenerate-jd both skip/refuse for these, so an
  -- externally-authored JD is never silently overwritten with an AI one.
  jd_source                TEXT NOT NULL DEFAULT 'generated' CHECK (jd_source IN ('generated','manual')),
  whatsapp_forward_link    TEXT,
  referral_message_link    TEXT,
  approval_summary_link    TEXT,
  posting_status           JSONB DEFAULT '{}',
  created_by               UUID REFERENCES users(id),
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_roles_status   ON roles(status);
CREATE INDEX IF NOT EXISTS idx_roles_priority ON roles(priority);

-- ─── Role Edit Log ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS role_edit_log (
  id           BIGSERIAL PRIMARY KEY,
  role_id      TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  field_name   TEXT NOT NULL,
  old_value    TEXT,
  new_value    TEXT,
  changed_by   UUID REFERENCES users(id),
  changed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  note         TEXT
);

CREATE INDEX IF NOT EXISTS idx_role_edit_log_role ON role_edit_log(role_id);

-- ─── Candidates ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS candidates (
  id                   TEXT PRIMARY KEY DEFAULT 'C' || LPAD(nextval('seq_candidate')::TEXT, 4, '0'),
  full_name            TEXT NOT NULL,
  email                TEXT,
  phone                TEXT,
  linkedin_url         TEXT,
  parsed_total_yoe     DECIMAL(4,1),
  parsed_skills        TEXT[],
  parsed_industries    TEXT[],
  parsed_education     TEXT,
  job_stability_months DECIMAL(5,1),
  career_progression   TEXT,
  parsing_completeness TEXT DEFAULT 'Not Parsed' CHECK (parsing_completeness IN ('Complete','Partial','Not Parsed')),
  hr_tags              TEXT[],
  duplicate_flag       BOOLEAN NOT NULL DEFAULT false,
  duplicate_of         TEXT REFERENCES candidates(id),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_candidates_email      ON candidates(email) WHERE email IS NOT NULL;
CREATE INDEX IF NOT EXISTS        idx_candidates_name       ON candidates(full_name);
CREATE INDEX IF NOT EXISTS        idx_candidates_skills     ON candidates USING GIN(parsed_skills);
CREATE INDEX IF NOT EXISTS        idx_candidates_industries ON candidates USING GIN(parsed_industries);
CREATE INDEX IF NOT EXISTS        idx_candidates_tags       ON candidates USING GIN(hr_tags);

-- ─── Agencies ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS agencies (
  id                          TEXT PRIMARY KEY DEFAULT 'AGN' || LPAD(nextval('seq_agency')::TEXT, 3, '0'),
  name                        TEXT NOT NULL,
  contact_name                TEXT,
  contact_email               TEXT,
  contact_phone               TEXT,
  contract_status             TEXT NOT NULL DEFAULT 'Active' CHECK (contract_status IN ('Active','Inactive','On Hold')),
  tier1_band                  TEXT,
  tier1_rate                  TEXT,
  tier2_band                  TEXT,
  tier2_rate                  TEXT,
  tier3_band                  TEXT,
  tier3_rate                  TEXT,
  replacement_guarantee_days  INTEGER DEFAULT 60,
  specialisations             TEXT,
  agreement_drive_link        TEXT,
  notes                       TEXT,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── candidate_edit_log / agency_edit_log: inline-editing audit trail ───────────
-- Same shape as role_edit_log, added for Phase 3 inline editing (Roles,
-- Candidates, Agencies) so all three entities get a consistent audit trail.
-- Must come after both candidates and agencies (FK references).
CREATE TABLE IF NOT EXISTS candidate_edit_log (
  id           BIGSERIAL PRIMARY KEY,
  candidate_id TEXT NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  field_name   TEXT NOT NULL,
  old_value    TEXT,
  new_value    TEXT,
  changed_by   UUID REFERENCES users(id),
  changed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  note         TEXT
);

CREATE INDEX IF NOT EXISTS idx_candidate_edit_log_candidate ON candidate_edit_log(candidate_id);

CREATE TABLE IF NOT EXISTS agency_edit_log (
  id         BIGSERIAL PRIMARY KEY,
  agency_id  TEXT NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
  field_name TEXT NOT NULL,
  old_value  TEXT,
  new_value  TEXT,
  changed_by UUID REFERENCES users(id),
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  note       TEXT
);

CREATE INDEX IF NOT EXISTS idx_agency_edit_log_agency ON agency_edit_log(agency_id);

-- ─── Assignment Repository (must come BEFORE interview_rounds) ────────────────
CREATE TABLE IF NOT EXISTS assignment_repo (
  id                TEXT PRIMARY KEY DEFAULT 'ASN' || LPAD(nextval('seq_assignment')::TEXT, 3, '0'),
  name              TEXT NOT NULL,
  role_category     TEXT,
  experience_level  TEXT CHECK (experience_level IN ('Junior','Mid','Senior','All')),
  skills_covered    TEXT[],
  difficulty_level  TEXT CHECK (difficulty_level IN ('Low','Medium','High')),
  problem_statement TEXT,
  evaluation_rubric TEXT,
  drive_link        TEXT,
  times_used        INTEGER NOT NULL DEFAULT 0,
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used         TIMESTAMPTZ
);

-- ─── Applications ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS applications (
  id                            TEXT PRIMARY KEY DEFAULT 'A' || LPAD(nextval('seq_application')::TEXT, 4, '0'),
  candidate_id                  TEXT NOT NULL REFERENCES candidates(id),
  role_id                       TEXT NOT NULL REFERENCES roles(id),
  application_date              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  source_channel                TEXT,
  sub_source                    TEXT,
  agency_id                     TEXT REFERENCES agencies(id),
  agency_fee_estimate           DECIMAL(10,2),
  stage                         TEXT NOT NULL DEFAULT 'Applied and Screened',
  status                        TEXT NOT NULL DEFAULT 'Active' CHECK (status IN (
                                  'Active','On Hold','Rejected','Withdrawn','Hold for Future','Joined','Closed')),
  recruiter_screening_status    TEXT NOT NULL DEFAULT 'New' CHECK (recruiter_screening_status IN (
                                  'New','Under Recruiter Review','Awaiting HM Review',
                                  'HM Shortlisted','Screening Hold','Screening Rejected')),
  current_ctc_fixed             DECIMAL(10,2),
  current_ctc_variable          DECIMAL(10,2),
  ectc                          DECIMAL(10,2),
  notice_period_days            INTEGER,
  current_location              TEXT,
  preferred_location            TEXT,
  resume_drive_link             TEXT,
  assignment_submission_link    TEXT,
  offer_letter_link             TEXT,
  ai_fit_score                  INTEGER CHECK (ai_fit_score BETWEEN 0 AND 100),
  ai_priority_bucket            TEXT CHECK (ai_priority_bucket IN ('Strong Fit','Review','Low Priority','Reject')),
  ai_skills_matched             TEXT[],
  ai_missing_skills             TEXT[],
  ai_risk_flags                 TEXT[],
  ai_eval_areas                 TEXT[],
  ai_score_summary              TEXT,
  ai_score_breakdown            JSONB,
  ai_scored_at                  TIMESTAMPTZ,
  hr_recruiter_summary          TEXT,
  hr_key_positives              TEXT,
  hr_key_concerns               TEXT,
  hr_comp_alignment             TEXT,
  hr_communication_assessment   TEXT,
  hr_priority_override          TEXT CHECK (hr_priority_override IN ('Normal','High','Critical')),
  hr_priority_override_reason   TEXT,
  hr_tags                       TEXT[],
  internal_risk_notes           TEXT,
  founder_review_flag           BOOLEAN NOT NULL DEFAULT false,
  founder_review_note           TEXT,
  founder_review_set_by         UUID REFERENCES users(id),
  founder_review_set_at         TIMESTAMPTZ,
  rejection_reason_cat          TEXT,
  rejection_reason_detail       TEXT,
  withdrawal_reason_cat         TEXT,
  withdrawal_reason_detail      TEXT,
  offer_stage                   TEXT,
  offer_approved_by             TEXT,
  offer_approval_date           DATE,
  offer_ctc_fixed               DECIMAL(10,2),
  offer_ctc_variable            DECIMAL(10,2),
  offer_joining_date            DATE,
  offer_sent_date               DATE,
  offer_accepted_date           DATE,
  joining_confidence            TEXT CHECK (joining_confidence IN ('High','Medium','Low')),
  last_hr_contact               DATE,
  joining_risk_notes            TEXT,
  joining_risk_auto_flag        BOOLEAN NOT NULL DEFAULT false,
  stage_entry_time              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sla_hours                     INTEGER,
  sla_breach                    BOOLEAN NOT NULL DEFAULT false,
  last_updated                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  next_action                   TEXT,
  next_action_owner             TEXT,
  UNIQUE(candidate_id, role_id)
);

CREATE INDEX IF NOT EXISTS idx_applications_candidate ON applications(candidate_id);
CREATE INDEX IF NOT EXISTS idx_applications_role      ON applications(role_id);
CREATE INDEX IF NOT EXISTS idx_applications_stage     ON applications(stage);
CREATE INDEX IF NOT EXISTS idx_applications_status    ON applications(status);
CREATE INDEX IF NOT EXISTS idx_applications_sla       ON applications(sla_breach) WHERE sla_breach = true;
CREATE INDEX IF NOT EXISTS idx_applications_founder   ON applications(founder_review_flag) WHERE founder_review_flag = true;

-- ─── Interview Rounds (after assignment_repo so FK works) ─────────────────────
CREATE TABLE IF NOT EXISTS interview_rounds (
  id                            TEXT PRIMARY KEY DEFAULT 'IR' || LPAD(nextval('seq_interview')::TEXT, 4, '0'),
  application_id                TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  round_name                    TEXT NOT NULL,
  round_type                    TEXT NOT NULL DEFAULT 'Standard' CHECK (round_type IN ('Standard','Assignment')),
  round_number                  INTEGER NOT NULL DEFAULT 1,
  interviewer_names             TEXT,
  scheduled_date                TIMESTAMPTZ,
  interview_mode                TEXT CHECK (interview_mode IN ('In-person','Video','Phone')),
  focus_areas                   TEXT[],
  feedback_status               TEXT NOT NULL DEFAULT 'Pending' CHECK (feedback_status IN ('Pending','Submitted','Overdue')),
  feedback_submitted_at         TIMESTAMPTZ,
  entered_by                    UUID REFERENCES users(id),
  eval_areas_assessed           TEXT[],
  scores_per_area               JSONB,
  overall_round_score           DECIMAL(3,1),
  confidence_level              TEXT CHECK (confidence_level IN ('Low','Medium','High')),
  overall_assessment            TEXT CHECK (overall_assessment IN ('Strong Positive','Positive','Neutral','Concern','Strong Concern')),
  strengths_observed            TEXT,
  key_concerns                  TEXT,
  unresolved_questions          TEXT,
  suggested_probe_areas         TEXT,
  round_recommendation          TEXT CHECK (round_recommendation IN ('Proceed','Proceed with Concerns','Hold','Reject')),
  notes                         TEXT,
  assignment_repo_id            TEXT REFERENCES assignment_repo(id),
  assignment_send_date          TIMESTAMPTZ,
  assignment_deadline           TIMESTAMPTZ,
  assignment_submission_date    TIMESTAMPTZ,
  assignment_submission_link    TEXT,
  assignment_outcome            TEXT CHECK (assignment_outcome IN ('Approved for Next Round','Assignment Resent','Rejected')),
  assignment_overall_score      DECIMAL(3,1),
  score_technical_accuracy      INTEGER CHECK (score_technical_accuracy BETWEEN 1 AND 5),
  score_problem_solving         INTEGER CHECK (score_problem_solving BETWEEN 1 AND 5),
  score_clarity                 INTEGER CHECK (score_clarity BETWEEN 1 AND 5),
  score_practical_thinking      INTEGER CHECK (score_practical_thinking BETWEEN 1 AND 5),
  score_completeness            INTEGER CHECK (score_completeness BETWEEN 1 AND 5),
  assignment_notes              TEXT,
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rounds_application ON interview_rounds(application_id);
CREATE INDEX IF NOT EXISTS idx_rounds_status      ON interview_rounds(feedback_status);

-- ─── Reference Checks ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ref_checks (
  id                  TEXT PRIMARY KEY DEFAULT 'RC' || LPAD(nextval('seq_refcheck')::TEXT, 3, '0'),
  application_id      TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  reference_contacts  TEXT,
  overall_outcome     TEXT CHECK (overall_outcome IN ('Strong Positive','Positive','Neutral','Concern','Red Flag')),
  positive_comments   TEXT,
  concerns_raised     TEXT,
  risk_level          TEXT CHECK (risk_level IN ('Low','Moderate','High')),
  ai_summary          TEXT,
  conducted_by        UUID REFERENCES users(id),
  conducted_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── Eval Questions ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS eval_questions (
  id                  TEXT PRIMARY KEY DEFAULT 'Q' || LPAD(nextval('seq_eval_question')::TEXT, 3, '0'),
  evaluation_area  TEXT NOT NULL,
  role_category    TEXT NOT NULL DEFAULT 'All',
  experience_level TEXT NOT NULL DEFAULT 'All',
  question_text    TEXT NOT NULL,
  question_type    TEXT CHECK (question_type IN ('Behavioural','Technical','Situational','Case')),
  priority         TEXT CHECK (priority IN ('Mandatory','Recommended','Optional')),
  source           TEXT NOT NULL DEFAULT 'HR-Curated' CHECK (source IN ('HR-Curated','AI-Suggested')),
  approved         BOOLEAN NOT NULL DEFAULT true,
  added_by         UUID REFERENCES users(id),
  added_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── Comp Benchmarks ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS comp_benchmarks (
  id                    TEXT PRIMARY KEY DEFAULT 'BEN' || LPAD(nextval('seq_comp_benchmark')::TEXT, 3, '0'),
  role_category       TEXT NOT NULL,
  experience_range    TEXT NOT NULL,
  internal_band_min   DECIMAL(8,2),
  internal_band_max   DECIMAL(8,2),
  market_band_min     DECIMAL(8,2),
  market_band_max     DECIMAL(8,2),
  currency            TEXT NOT NULL DEFAULT 'LPA',
  notes               TEXT,
  last_updated        DATE,
  updated_by          UUID REFERENCES users(id)
);

-- ─── Activity Log ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS activity_log (
  id                BIGSERIAL PRIMARY KEY,
  application_id    TEXT REFERENCES applications(id) ON DELETE SET NULL,
  candidate_id      TEXT REFERENCES candidates(id) ON DELETE SET NULL,
  role_id           TEXT REFERENCES roles(id) ON DELETE SET NULL,
  event_type        TEXT NOT NULL,
  event_detail      TEXT,
  old_value         TEXT,
  new_value         TEXT,
  performed_by      UUID REFERENCES users(id),
  performed_by_name TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_activity_log_application ON activity_log(application_id);
CREATE INDEX IF NOT EXISTS idx_activity_log_candidate   ON activity_log(candidate_id);
CREATE INDEX IF NOT EXISTS idx_activity_log_created     ON activity_log(created_at DESC);

-- ─── Pending Actions ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pending_actions (
  id             BIGSERIAL PRIMARY KEY,
  owner_type     TEXT NOT NULL,
  priority_level TEXT NOT NULL DEFAULT 'High' CHECK (priority_level IN ('Critical','High','Normal')),
  action_type    TEXT NOT NULL,
  description    TEXT NOT NULL,
  application_id TEXT REFERENCES applications(id) ON DELETE CASCADE,
  candidate_name TEXT,
  role_title     TEXT,
  hours_overdue  DECIMAL(6,1) NOT NULL DEFAULT 0,
  resolved       BOOLEAN NOT NULL DEFAULT false,
  resolved_at    TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pending_actions_owner    ON pending_actions(owner_type);
CREATE INDEX IF NOT EXISTS idx_pending_actions_resolved ON pending_actions(resolved) WHERE resolved = false;

-- ─── Notification Log ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS notification_log (
  id             BIGSERIAL PRIMARY KEY,
  application_id TEXT REFERENCES applications(id) ON DELETE SET NULL,
  method         TEXT NOT NULL CHECK (method IN ('email','whatsapp','sms','call')),
  direction      TEXT NOT NULL DEFAULT 'outbound' CHECK (direction IN ('outbound','inbound')),
  outcome        TEXT,
  notes          TEXT,
  logged_by      UUID REFERENCES users(id),
  logged_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── Triggers ─────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION update_updated_at()
RETURNS TRIGGER AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS roles_updated_at ON roles;
CREATE TRIGGER roles_updated_at      BEFORE UPDATE ON roles      FOR EACH ROW EXECUTE FUNCTION update_updated_at();
DROP TRIGGER IF EXISTS applications_updated_at ON applications;
CREATE TRIGGER applications_updated_at BEFORE UPDATE ON applications FOR EACH ROW EXECUTE FUNCTION update_updated_at();
DROP TRIGGER IF EXISTS candidates_updated_at ON candidates;
CREATE TRIGGER candidates_updated_at BEFORE UPDATE ON candidates  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
DROP TRIGGER IF EXISTS interview_rounds_updated_at ON interview_rounds;
CREATE TRIGGER interview_rounds_updated_at BEFORE UPDATE ON interview_rounds FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE OR REPLACE FUNCTION flag_ctc_change()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.ctc_band IS DISTINCT FROM NEW.ctc_band THEN
    INSERT INTO pending_actions (owner_type, priority_level, action_type, description, role_title)
    VALUES ('Leadership / Founders','High','Compensation change flag',
      'CTC band changed on ' || NEW.title || ': "' || COALESCE(OLD.ctc_band,'—') || '" → "' || COALESCE(NEW.ctc_band,'—') || '"',
      NEW.title);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS roles_ctc_change ON roles;
CREATE TRIGGER roles_ctc_change AFTER UPDATE ON roles FOR EACH ROW EXECUTE FUNCTION flag_ctc_change();


-- GIN indexes on applications array columns (AI scoring + HR tags)
CREATE INDEX IF NOT EXISTS idx_applications_ai_skills_matched ON applications USING GIN(ai_skills_matched) WHERE ai_skills_matched IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_applications_ai_missing_skills  ON applications USING GIN(ai_missing_skills)  WHERE ai_missing_skills  IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_applications_ai_eval_areas      ON applications USING GIN(ai_eval_areas)      WHERE ai_eval_areas      IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_applications_ai_risk_flags      ON applications USING GIN(ai_risk_flags)      WHERE ai_risk_flags      IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_applications_hr_tags            ON applications USING GIN(hr_tags)            WHERE hr_tags            IS NOT NULL;

COMMIT;
-- ═════════════════════════════════════════════════════════════════════════════
-- CONSOLIDATED SCHEMA PATCH — everything added during this session
-- Safe to run multiple times (all IF NOT EXISTS). Apply to:
--   1. Local Docker DB directly (immediate fix)
--   2. schema.sql (permanent — survives docker-compose down -v)
-- ═════════════════════════════════════════════════════════════════════════════

-- ── candidates: real profile fields (replaces "parsed_*" assumption) ──────────
ALTER TABLE candidates
  ADD COLUMN IF NOT EXISTS current_ctc_fixed     NUMERIC,
  ADD COLUMN IF NOT EXISTS current_ctc_variable  NUMERIC,
  ADD COLUMN IF NOT EXISTS current_esops         NUMERIC,
  ADD COLUMN IF NOT EXISTS expected_ctc          NUMERIC,
  ADD COLUMN IF NOT EXISTS notice_period_days    INTEGER,
  ADD COLUMN IF NOT EXISTS current_company       TEXT,
  ADD COLUMN IF NOT EXISTS current_industry      TEXT,
  ADD COLUMN IF NOT EXISTS current_designation   TEXT,
  ADD COLUMN IF NOT EXISTS current_location      TEXT,
  ADD COLUMN IF NOT EXISTS years_of_experience   NUMERIC,
  ADD COLUMN IF NOT EXISTS resume_drive_link     TEXT;

CREATE INDEX IF NOT EXISTS idx_candidates_yoe ON candidates(years_of_experience);
CREATE INDEX IF NOT EXISTS idx_candidates_expected_ctc ON candidates(expected_ctc);

-- ── candidates: languages known (Job Application Form, asked once, candidate-level) ──
ALTER TABLE candidates
  ADD COLUMN IF NOT EXISTS languages_known TEXT;

-- ── applications: missing updated_at (trigger target) ──────────────────────────
ALTER TABLE applications
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- ── applications: qualifications pitch (Job Application Form, asked per role
-- branch, so it's a per-application field, not a candidate-level one) ──────────
ALTER TABLE applications
  ADD COLUMN IF NOT EXISTS qualifications_note TEXT;

-- ── applications: role-specific screening question answers (Job Application
-- Form, asked per role branch — captured dynamically by question header
-- text, not a hardcoded per-role column map, so new roles' sections are
-- picked up automatically) ─────────────────────────────────────────────────
ALTER TABLE applications
  ADD COLUMN IF NOT EXISTS screening_answers JSONB;

-- ── applications: 8-dimension ResumeIQ scoring rubric ──────────────────────────
ALTER TABLE applications
  ADD COLUMN IF NOT EXISTS score_technical       INTEGER,
  ADD COLUMN IF NOT EXISTS score_technical_note  TEXT,
  ADD COLUMN IF NOT EXISTS score_experience      INTEGER,
  ADD COLUMN IF NOT EXISTS score_experience_note TEXT,
  ADD COLUMN IF NOT EXISTS score_industry_fit       INTEGER,
  ADD COLUMN IF NOT EXISTS score_industry_fit_note  TEXT,
  ADD COLUMN IF NOT EXISTS score_culture_fit        INTEGER,
  ADD COLUMN IF NOT EXISTS score_culture_fit_note   TEXT,
  ADD COLUMN IF NOT EXISTS score_role_alignment      INTEGER,
  ADD COLUMN IF NOT EXISTS score_role_alignment_note TEXT,
  ADD COLUMN IF NOT EXISTS score_trajectory       INTEGER,
  ADD COLUMN IF NOT EXISTS score_trajectory_note  TEXT,
  ADD COLUMN IF NOT EXISTS score_leadership       INTEGER,
  ADD COLUMN IF NOT EXISTS score_leadership_note  TEXT,
  ADD COLUMN IF NOT EXISTS score_communication      INTEGER,
  ADD COLUMN IF NOT EXISTS score_communication_note TEXT,
  ADD COLUMN IF NOT EXISTS score_avg              NUMERIC(3,1),
  ADD COLUMN IF NOT EXISTS score_strengths        TEXT[],
  ADD COLUMN IF NOT EXISTS score_red_flags        TEXT[],
  ADD COLUMN IF NOT EXISTS score_summary          TEXT,
  ADD COLUMN IF NOT EXISTS score_recommendation   TEXT CHECK (score_recommendation IN ('Strong Yes','Yes','Maybe','No')),
  ADD COLUMN IF NOT EXISTS score_resume_read      BOOLEAN,
  ADD COLUMN IF NOT EXISTS score_computed_at      TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_applications_score_avg ON applications(score_avg DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_applications_score_red_flags
  ON applications USING GIN(score_red_flags) WHERE score_red_flags IS NOT NULL;

-- ── applications: GIN indexes on AI/HR array columns (perf) ────────────────────
CREATE INDEX IF NOT EXISTS idx_applications_ai_skills_matched
  ON applications USING GIN(ai_skills_matched) WHERE ai_skills_matched IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_applications_ai_missing_skills
  ON applications USING GIN(ai_missing_skills) WHERE ai_missing_skills IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_applications_ai_eval_areas
  ON applications USING GIN(ai_eval_areas) WHERE ai_eval_areas IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_applications_ai_risk_flags
  ON applications USING GIN(ai_risk_flags) WHERE ai_risk_flags IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_applications_hr_tags
  ON applications USING GIN(hr_tags) WHERE hr_tags IS NOT NULL;

-- ── roles: fields from the Requisition Form not previously captured ────────────
ALTER TABLE roles
  ADD COLUMN IF NOT EXISTS new_or_replacement    TEXT,
  ADD COLUMN IF NOT EXISTS vacancy_reason         TEXT,
  ADD COLUMN IF NOT EXISTS appointment_type       TEXT,
  ADD COLUMN IF NOT EXISTS qualification_required TEXT,
  ADD COLUMN IF NOT EXISTS requisition_source_row TEXT;

-- ── roles.vacancy_reason: widened to TEXT[] — "Vacancy Caused Due To" is a
-- multi-select field on the Requisition Form (Google Forms joins checkbox
-- selections with ", " in the response sheet), so the Create Role form's
-- own multi-select needs the same array shape. USING splits any existing
-- scalar value back into its real selections rather than wrapping the whole
-- joined string as one element.
-- Guarded so a second run (the column is already text[]) is a no-op instead of an error.
DO $$
BEGIN
  IF (SELECT data_type FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'roles' AND column_name = 'vacancy_reason') <> 'ARRAY' THEN
    ALTER TABLE roles
      ALTER COLUMN vacancy_reason TYPE TEXT[]
      USING CASE WHEN vacancy_reason IS NULL THEN NULL ELSE string_to_array(vacancy_reason, ', ') END;
  END IF;
END $$;

-- ── users: OAuth columns (google_id, avatar_url, auth_provider) ────────────────
-- Only needed if this hasn't already been applied — safe no-op otherwise.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS google_id      TEXT UNIQUE,
  ADD COLUMN IF NOT EXISTS avatar_url     TEXT,
  ADD COLUMN IF NOT EXISTS auth_provider  TEXT NOT NULL DEFAULT 'password'
    CHECK (auth_provider IN ('password','google','both'));
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;

-- ── eval_questions / comp_benchmarks: dedicated sequences (dedup fix) ──────────
CREATE SEQUENCE IF NOT EXISTS seq_eval_question  START 14 INCREMENT 1;
CREATE SEQUENCE IF NOT EXISTS seq_comp_benchmark START 13 INCREMENT 1;

-- ── interview_rounds: interviewer_emails (replaces free-text interviewer_names) ──
-- Google Calendar needs real, validated email addresses as attendees —
-- free-text names ("Alex, Satyadev") can't be invited. Migrates any existing
-- comma-separated names into a TEXT[] on a best-effort split+trim basis.
-- Guarded by an existence check (unlike every other patch above, this one
-- actually drops a column) so it stays safe to run multiple times and
-- reproduces correctly on a from-scratch docker-compose down -v rebuild.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'interview_rounds' AND column_name = 'interviewer_names'
  ) THEN
    ALTER TABLE interview_rounds ADD COLUMN IF NOT EXISTS interviewer_emails TEXT[];

    UPDATE interview_rounds ir
    SET interviewer_emails = sub.emails
    FROM (
      SELECT id, array_agg(NULLIF(trim(elem), '')) FILTER (WHERE trim(elem) <> '') AS emails
      FROM interview_rounds, unnest(string_to_array(interviewer_names, ',')) AS elem
      WHERE interviewer_names IS NOT NULL
      GROUP BY id
    ) sub
    WHERE ir.id = sub.id;

    ALTER TABLE interview_rounds DROP COLUMN interviewer_names;
  END IF;
END $$;

-- ── interview_rounds: Calendar-event support ────────────────────────────────
ALTER TABLE interview_rounds
  ADD COLUMN IF NOT EXISTS duration_minutes    INTEGER NOT NULL DEFAULT 60,
  ADD COLUMN IF NOT EXISTS calendar_event_id    TEXT,
  ADD COLUMN IF NOT EXISTS calendar_event_link  TEXT,
  ADD COLUMN IF NOT EXISTS calendar_sync_error  TEXT;

-- ── ref_checks: redesign to the fields actually used by the Add Reference
-- Check UI — the original columns (reference_contacts, overall_outcome,
-- positive_comments, concerns_raised, risk_level, ai_summary) were never
-- wired to any frontend and never used in production (confirmed 0 rows),
-- so replaced outright rather than left alongside the new structured
-- fields. ────────────────────────────────────────────────────────────────────
ALTER TABLE ref_checks
  DROP COLUMN IF EXISTS reference_contacts,
  DROP COLUMN IF EXISTS overall_outcome,
  DROP COLUMN IF EXISTS positive_comments,
  DROP COLUMN IF EXISTS concerns_raised,
  DROP COLUMN IF EXISTS risk_level,
  DROP COLUMN IF EXISTS ai_summary,
  ADD COLUMN IF NOT EXISTS reference_name TEXT NOT NULL,
  ADD COLUMN IF NOT EXISTS reference_number TEXT NOT NULL,
  ADD COLUMN IF NOT EXISTS relationship TEXT NOT NULL
    CHECK (relationship IN ('Reporting Manager','Direct Reportee','Teammate','Colleague','Founder/Leadership')),
  ADD COLUMN IF NOT EXISTS reference_call_notes TEXT,
  ADD COLUMN IF NOT EXISTS feedback TEXT NOT NULL
    CHECK (feedback IN ('Excellent','Good','Average','Below Expectations','Poor'));

-- ── interview_rounds: Assignment email-send support ─────────────────────────
-- "Schedule Assignment" no longer opens a calendar-style modal (assignments
-- never had a calendar sync to begin with — see the Calendar-event support
-- block above, which only ever fires for round_type='Standard'). It now
-- composes and sends a real email to the candidate from hr@digitalpaani.com.
-- assignment_link is the PER-SEND value (prefilled from, but independently
-- editable/overridable relative to, roles.approval_summary_link) — kept
-- distinct so one send can deviate without mutating the role's default link.
-- assignment_email_error mirrors calendar_sync_error's graceful-degradation
-- pattern exactly.
ALTER TABLE interview_rounds
  ADD COLUMN IF NOT EXISTS assignment_mail_body       TEXT,
  ADD COLUMN IF NOT EXISTS assignment_cc               TEXT[],
  ADD COLUMN IF NOT EXISTS assignment_link             TEXT,
  ADD COLUMN IF NOT EXISTS assignment_supporting_docs  TEXT,
  ADD COLUMN IF NOT EXISTS assignment_email_error      TEXT;

-- ── users: super_admin tier + auth_provider constraint correction ──────────
-- super_admin is a strict superset of hr_recruiter/leadership (see
-- middleware/auth.ts's isHRTier()) — assigned to exactly one person by
-- policy, never exposed as a selectable role in the User Management UI.
-- The auth_provider correction brings this file in line with production's
-- actual constraint ('email','google','both') — production had already
-- drifted from this file's original ('password','google','both') with no
-- behavioral difference (the value is descriptive only, never branched on).
ALTER TABLE users
  DROP CONSTRAINT IF EXISTS users_persona_check,
  ADD CONSTRAINT users_persona_check
    CHECK (persona IN ('hr_recruiter','hiring_manager','interviewer','leadership','super_admin'));

ALTER TABLE users
  DROP CONSTRAINT IF EXISTS users_auth_provider_check,
  ADD CONSTRAINT users_auth_provider_check
    CHECK (auth_provider IN ('email','google','both')),
  ALTER COLUMN auth_provider SET DEFAULT 'email';

-- ── applications: remove 'On Hold' status, folded into 'Hold for Future' ────
-- Both meant the same real-world thing per product decision — one value
-- survives. Run the data migration BEFORE this constraint swap on any
-- connection: UPDATE applications SET status='Hold for Future' WHERE
-- status='On Hold'; (done manually on Supabase/local Docker, not repeated
-- here since this file is schema-only, not a data migration script).
ALTER TABLE applications
  DROP CONSTRAINT IF EXISTS applications_status_check,
  ADD CONSTRAINT applications_status_check
    CHECK (status IN ('Active','Rejected','Withdrawn','Hold for Future','Joined','Closed'));

-- ── pending_actions: role_id (clickable rows with no application_id, e.g.
-- the CTC-change trigger) + responsible_person (the specific HM name /
-- interviewer email an owner-type-grouped action is actually assigned to,
-- distinct from owner_type itself which is just the broad category) ────────
ALTER TABLE pending_actions
  ADD COLUMN IF NOT EXISTS role_id TEXT REFERENCES roles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS responsible_person TEXT;

-- Foreign-key indexes (2026-11-17). pending_actions.application_id and .role_id both reference a parent table
-- (ON DELETE CASCADE / SET NULL) and had no index, so every delete of an application or role scanned the whole
-- table. Already applied to production and local Docker the same day; IF NOT EXISTS keeps this a no-op there.
CREATE INDEX IF NOT EXISTS idx_pending_actions_application_id ON pending_actions(application_id);
CREATE INDEX IF NOT EXISTS idx_pending_actions_role_id        ON pending_actions(role_id);

CREATE OR REPLACE FUNCTION flag_ctc_change()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.ctc_band IS DISTINCT FROM NEW.ctc_band THEN
    INSERT INTO pending_actions (owner_type, priority_level, action_type, description, role_title, role_id)
    VALUES ('Leadership / Founders','High','Compensation change flag',
      'CTC band changed on ' || NEW.title || ': "' || COALESCE(OLD.ctc_band,'—') || '" → "' || COALESCE(NEW.ctc_band,'—') || '"',
      NEW.title, NEW.id);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Mandatory justification for shortlisting a candidate 15%+ over the role's
-- CTC band (backend/src/utils/budget.ts's isSeverelyOverBudget) — enforced
-- in POST /applications/:id/stage, not just the frontend gate.
ALTER TABLE applications
  ADD COLUMN IF NOT EXISTS budget_exception_reason_cat TEXT,
  ADD COLUMN IF NOT EXISTS budget_exception_reason_detail TEXT;

-- Role activity timeline (item #25) now writes activity_log rows keyed
-- purely on role_id (Role Created/Updated/Approved, JD Generated) — the
-- table already had the column, it just had no dedicated index the way
-- application_id/candidate_id do.
CREATE INDEX IF NOT EXISTS idx_activity_log_role ON activity_log(role_id);

-- roles.id's default used LPAD(..., 3, '0') — Postgres's lpad TRUNCATES
-- (from the right) once the sequence value itself is already longer than
-- the target width, so once seq_role passed 999 every new role silently
-- collided with an existing low-numbered id (nextval 1039 → 'R103', already
-- taken) instead of erroring clearly or producing a new id. Widened to 4
-- digits, matching candidates'/applications' own C####/A#### width — plenty
-- of headroom for real usage, existing 3-digit ids (R001-R999) are
-- untouched and coexist fine since role ids are opaque TEXT, not
-- fixed-width-parsed anywhere.
ALTER TABLE roles ALTER COLUMN id SET DEFAULT 'R' || LPAD(nextval('seq_role')::TEXT, 4, '0');

-- Agencies revamp — richer per-agency agreement terms, sourced from a
-- manual review of each vendor's signed agreement (recruiter-agreement-
-- analysis.html, not part of this repo). Existing tier1-3_band/rate +
-- replacement_guarantee_days + agreement_drive_link stay as-is; these are
-- the additional fields needed to give "Commission Tiers", "Replacement",
-- and "Billing and Payment terms" real detail on the agency detail page
-- instead of just the single summary figure each already had.
ALTER TABLE agencies
  ADD COLUMN IF NOT EXISTS ctc_definition          TEXT,
  ADD COLUMN IF NOT EXISTS market_positioning      TEXT,
  ADD COLUMN IF NOT EXISTS replacement_triggers    TEXT,
  ADD COLUMN IF NOT EXISTS replacement_exclusions  TEXT,
  ADD COLUMN IF NOT EXISTS replacement_remedy      TEXT,
  ADD COLUMN IF NOT EXISTS replacement_conditions  TEXT,
  ADD COLUMN IF NOT EXISTS billing_invoice_trigger TEXT,
  ADD COLUMN IF NOT EXISTS billing_invoice_raised  TEXT,
  ADD COLUMN IF NOT EXISTS billing_payment_due     TEXT,
  ADD COLUMN IF NOT EXISTS billing_effective_window TEXT,
  ADD COLUMN IF NOT EXISTS billing_late_penalty    TEXT;

-- Candidate sourcing — where a candidate was originally found, distinct
-- from applications.source_channel (which tracks how one SPECIFIC
-- application arrived, e.g. "Job Application Form"). Not mandatory.
-- sourced_by_agency_id is only meaningful (and only required, enforced at
-- the API layer, not here) when source = 'Agency'.
-- 'LinkedIn' below was originally 'Linkedin' (wrong capitalization) in both
-- this file and RECRUITMENT_CHANNELS (frontend/src/types/index.ts) — fixed
-- in both places together, with existing Supabase/local Docker rows and the
-- candidates_source_check constraint itself migrated to match (482/8 rows on
-- Supabase, 483/23 on local Docker, across candidates.source and
-- roles.recruitment_mode respectively).
ALTER TABLE candidates
  ADD COLUMN IF NOT EXISTS source TEXT CHECK (source IN ('Naukri/IIMjobs','LinkedIn','Internal Referral','Agency','Direct Outreach')),
  ADD COLUMN IF NOT EXISTS sourced_by_agency_id TEXT REFERENCES agencies(id);

-- ── users: merge 'interviewer' persona into 'hiring_manager' ────────────────
-- Product decision: interviewer and hiring_manager are functionally
-- identical everywhere in the app today (interview-feedback submission
-- rights are gated by interview_rounds.interviewer_emails, an email match,
-- not persona) — the only real persona-keyed branch on 'interviewer'
-- (dashboard.ts's /pending route) was already dead code, since nothing has
-- ever inserted a pending_actions row with owner_type='Interviewer'.
-- Confirmed zero production users hold this persona; run the data migration
-- BEFORE this constraint swap on any connection:
--   UPDATE users SET persona='hiring_manager' WHERE persona='interviewer';
ALTER TABLE users
  DROP CONSTRAINT IF EXISTS users_persona_check,
  ADD CONSTRAINT users_persona_check
    CHECK (persona IN ('hr_recruiter','hiring_manager','leadership','super_admin'));

-- ── applications: retire 'Resume Review'/'Shortlisted' as distinct stages ───
-- Product decision (2026-09-01): every applicant now runs through ResumeIQ
-- scoring and is shortlist-eligible straight from 'Applied' — a Hiring
-- Manager shortlists directly into 'Interview Round 1', with no separate
-- intermediate stage. STAGE_ORDER/STAGES (backend/frontend types/index.ts)
-- were reduced from 13 to 11 stages accordingly, but `applications.stage`
-- is plain TEXT with no CHECK constraint, so existing rows already sitting
-- at the old stage values need this one-time migration — otherwise they'd
-- keep displaying a stage badge that no longer exists anywhere else in the
-- app, and would never be picked up by the new stage-keyed SLA breach
-- checks in slaChecker.ts. Also resolves any 'Interview to be Scheduled'
-- pending_actions left dangling by the same change (that breach type, keyed
-- to the old 'Shortlisted' stage, was retired outright as redundant with
-- the pre-existing 'Interview 1 Not Scheduled' check once shortlisting
-- lands a candidate directly at Interview Round 1 — see slaChecker.ts).
-- Applied to local Docker (378/67/64 rows) and Supabase (373/10/0 rows) on
-- 2026-09-01:
--   UPDATE applications SET stage = 'Applied' WHERE stage = 'Resume Review';
--   UPDATE applications SET stage = 'Interview Round 1' WHERE stage = 'Shortlisted';
--   UPDATE pending_actions SET resolved = true, resolved_at = NOW()
--     WHERE action_type = 'Interview to be Scheduled' AND resolved = false;

-- ── applications: rename stage 'Applied' -> 'Applied and Screened' ──────────
-- Product decision (2026-09-01, same day as the retirement above): the
-- stage name itself should signal that ResumeIQ has already scored the
-- candidate by the time they're sitting here, not just that they submitted
-- an application. Same "TEXT column, no CHECK constraint, migrate rows
-- alongside the type change" treatment as every other stage rename in this
-- file — applied to local Docker (6072 rows) and Supabase (583 rows) on
-- 2026-09-01:
--   UPDATE applications SET stage = 'Applied and Screened' WHERE stage = 'Applied';
-- No pending_actions cleanup needed for this one specifically (unlike the
-- retirement above) — slaChecker.ts's resolveStaleStageActionTypes() sweep
-- (added the same day) now catches this general class of staleness on
-- every SLA check going forward, not just as a one-time patch.
--
-- Follow-up, same day: the CREATE TABLE text above was updated to the new
-- DEFAULT, but the live column-level DEFAULT on both Supabase and local
-- Docker was never actually altered to match — so any INSERT that omitted
-- `stage` still silently fell back to the retired 'Applied' value. This
-- produced 3 stray rows in production during a brief deploy-propagation
-- window, re-migrated by re-running the UPDATE above. Fixed for good with:
--   ALTER TABLE applications ALTER COLUMN stage SET DEFAULT 'Applied and Screened';
-- applied to both Supabase and local Docker on 2026-09-01.

-- ── Every prefixed-sequence id default: fix LPAD truncation past its pad
-- width (2026-09-05) ─────────────────────────────────────────────────────────
-- Postgres LPAD(str, N, '0') TRUNCATES (keeps only the first N characters)
-- once str is already >= N characters — it does not just skip padding. Every
-- CREATE TABLE above using the naive `'PREFIX' || LPAD(nextval(seq)::TEXT, N,
-- '0')` form (roles, candidates, applications, interview_rounds — N=4;
-- agencies, assignment_repo, comp_benchmarks, eval_questions, ref_checks —
-- N=3) silently collided every id with an earlier one sharing the same
-- truncated prefix the instant its sequence crossed 10^N-1 — e.g. once
-- seq_candidate passed 9999, values 10380-10389 all produced the identical
-- id 'C1038'. Caught in local Docker after this session's testing pushed
-- seq_candidate past 9999 (~10k real candidates accumulated): every
-- subsequent candidate INSERT failed with "duplicate key value violates
-- unique constraint candidates_pkey", cascading into ~180 unrelated
-- Playwright test failures across files that transitively create a
-- candidate. Confirmed the same class of bug existed (dormant, not yet
-- triggered) on every other id column listed above, including the ALTER
-- just above at line ~709 that widened roles from 3 to 4 digits without
-- fixing the actual truncation mechanism, just deferring it.
--
-- format_seq_id() calls nextval() exactly once and only pads when the
-- number is still narrower than pad_width, otherwise uses it as-is;
-- existing already-generated ids are completely unaffected either way.
-- Applied to Supabase, then local Docker, then here, 2026-09-05.
CREATE OR REPLACE FUNCTION format_seq_id(seq regclass, prefix TEXT, pad_width INT) RETURNS TEXT AS $$
  SELECT prefix || (CASE WHEN LENGTH(v::TEXT) >= pad_width THEN v::TEXT ELSE LPAD(v::TEXT, pad_width, '0') END)
  FROM (SELECT nextval(seq) AS v) s;
$$ LANGUAGE SQL;

ALTER TABLE roles             ALTER COLUMN id SET DEFAULT format_seq_id('seq_role', 'R', 4);
ALTER TABLE candidates        ALTER COLUMN id SET DEFAULT format_seq_id('seq_candidate', 'C', 4);
ALTER TABLE applications      ALTER COLUMN id SET DEFAULT format_seq_id('seq_application', 'A', 4);
ALTER TABLE interview_rounds  ALTER COLUMN id SET DEFAULT format_seq_id('seq_interview', 'IR', 4);
ALTER TABLE agencies          ALTER COLUMN id SET DEFAULT format_seq_id('seq_agency', 'AGN', 3);
ALTER TABLE assignment_repo   ALTER COLUMN id SET DEFAULT format_seq_id('seq_assignment', 'ASN', 3);
ALTER TABLE comp_benchmarks   ALTER COLUMN id SET DEFAULT format_seq_id('seq_comp_benchmark', 'BEN', 3);
ALTER TABLE eval_questions    ALTER COLUMN id SET DEFAULT format_seq_id('seq_eval_question', 'Q', 3);
ALTER TABLE ref_checks        ALTER COLUMN id SET DEFAULT format_seq_id('seq_refcheck', 'RC', 3);

-- ── applications: rejection-email support (2026-09-09) ──────────────────────
-- Mirrors interview_rounds.assignment_send_date/assignment_email_error's own
-- graceful-degradation pattern exactly — the "send rejection email" checkbox
-- on the reject flow composes/edits the draft client-side and submits the
-- final subject/body verbatim in the same POST /applications/:id/status
-- request that changes status; a failed send never blocks or rolls back the
-- rejection, it just persists here for visibility instead.
ALTER TABLE applications
  ADD COLUMN IF NOT EXISTS rejection_email_sent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS rejection_email_error   TEXT;

-- ── pending_actions: orphaned pre-rewrite action_type cleanup (2026-09-09) ──
-- Two action_type strings from a since-rewritten SLA engine (pre-dating
-- 2026-09-01's stage-simplification rewrite, before per-round action types
-- like 'Interview 1 Feedback Due' existed) were invisible to
-- resolveStaleStageActionTypes()'s own `action_type = ANY(...)` cleanup
-- sweep — that sweep only ever recognizes CURRENTLY-known action_types to
-- begin with, so a historical rename's old name was never "one of ours" to
-- clean up, and sat unresolved forever no matter how stale.
--
-- 'Interview feedback due' — fully dead, no current code path creates it
-- (superseded by the per-round 'Interview 1/2 Feedback Due'/'Founders Round
-- Feedback Due' types). Verified via direct query before applying: every
-- unresolved row either (a) had a current-style pending_actions row already
-- covering the same application, or (b) pointed at an interview scheduled
-- in the future (not actually overdue under today's rules) — zero genuine
-- breaches were masked. Applied to local Docker (1060 rows) and Supabase
-- (0 rows — production never carried this pre-rewrite engine's data) on
-- 2026-09-09:
--   UPDATE pending_actions SET resolved=true, resolved_at=NOW()
--     WHERE action_type='Interview feedback due' AND resolved=false;
--
-- 'HM shortlist review' — still actively created today
-- (applications.ts, on Applied and Screened -> Interview Round 1), but
-- until this same date was only ever resolved via the separate
-- recruiter_screening_status -> 'HM Shortlisted' transition — never by the
-- application's stage simply moving on again (unlike every other
-- stage-keyed action type). Any application that reached a LATER stage
-- without that specific screening-status update stayed stuck open forever.
-- This one-time cleanup only resolves that already-stuck subset (stage <>
-- 'Interview Round 1' — i.e. the pipeline has unambiguously already moved
-- past the point this row was raised for); a row still open for an
-- application genuinely AT Interview Round 1 is left untouched (real,
-- possibly-still-pending HM work, not proven stale). Applied to local
-- Docker (43 rows) and Supabase (5 rows) on 2026-09-09:
--   UPDATE pending_actions pa SET resolved=true, resolved_at=NOW()
--     FROM applications a
--     WHERE pa.application_id=a.id AND pa.action_type='HM shortlist review'
--       AND pa.resolved=false AND a.stage <> 'Interview Round 1';
--
-- Fixed for good, same day, three ways (see slaChecker.ts/applications.ts/
-- interviews.ts): (1) 'HM shortlist review' now also resolves on ANY stage
-- change via applications.ts's existing per-application stage-SLA sweep,
-- not just the recruiter_screening_status path; (2) 'Schedule interview'
-- (applications.ts, raised for HR on reaching 'HM Shortlisted' — found to
-- have NO resolve path at all, not even a partial one) now resolves in
-- interviews.ts alongside NOT_SCHEDULED_ACTION_TYPES once a round is
-- actually scheduled; (3) a new resolveUnknownActionTypes() sweep in
-- slaChecker.ts now resolves any pending_actions row whose action_type
-- isn't in ANY currently-recognized set at all — the general form of the
-- 'Interview feedback due' case above — so a future full rename/retirement
-- self-heals instead of needing another manual cleanup pass like this one.
-- 'HM shortlist review' and 'Schedule interview' aren't included in that
-- sweep's blocklist since they're still actively created; only a string no
-- current code path produces at all — like 'Interview feedback due' was —
-- ever qualifies.
--
-- That general sweep immediately proved its worth the first time it ran in
-- local Docker: it caught FOUR more pre-rewrite action_type strings beyond
-- the two manually cleaned up above, none reachable from any current code
-- path (confirmed by grep) and none requiring their own manual UPDATE —
-- 'Idle candidate' (lowercase — a stray casing variant of today's 'Idle
-- Candidate', 3359 rows), 'Resume to triage' (206), 'Reference check to
-- initiate' (48), and 'Offer follow-up' (15), all from the same pre-2026-09
-- SLA engine as 'Interview feedback due'/'HM shortlist review' above. Left
-- undocumented here individually on purpose — the whole point of this sweep
-- is that a class of bug like this no longer needs a bespoke writeup.

-- ── Sourcing Execution & Accountability module — P1 tables (2026-10-14) ─────
-- Spec: docs/SourcingModule_PRD_v2.md. Everything here is additive and inert until
-- SOURCING_ENABLED=true in the backend env: no existing table, column, constraint or
-- trigger is touched. Design rules this block encodes:
--   * BIGSERIAL ids (not prefixed sequences) -> no LPAD/format_seq_id exposure. node-pg
--     returns int8 as a STRING, so TS id types for these tables are `string`.
--   * `CREATE ... IF NOT EXISTS` throughout (Docker only runs schema.sql on an empty volume).
--   * ROW LEVEL SECURITY enabled with NO policies on every new table: the backend connects
--     as a role that bypasses RLS (postgres / the Docker superuser), while this blocks
--     PostgREST/anon access. (The 17 pre-existing tables are still RLS-off — flagged
--     separately, not changed here.)
--   * sourcing_exceptions' uniqueness covers every NON-TERMINAL status, so the engine can
--     never insert a duplicate for a snoozed/blocked exception; correctness comes from the
--     index, not from the engine's in-process throttle.
--   * channel is a free TEXT validated in code (SOURCING_CHANNELS) — no CHECK, so adding a
--     channel later (Campus) needs no migration.
CREATE TABLE IF NOT EXISTS sourcing_settings (
  key         TEXT PRIMARY KEY,
  value       JSONB NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by  UUID REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS sourcing_plans (
  id               BIGSERIAL PRIMARY KEY,
  role_id          TEXT NOT NULL UNIQUE REFERENCES roles(id) ON DELETE CASCADE,
  owner_user_id    UUID REFERENCES users(id),               -- UNUSED since 2026-10-19: sourcing is owned by the HR/Admin persona as a whole (column kept; no migration)
  status           TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','paused','closed')),
  strategy_note    TEXT,
  baseline         JSONB,                                   -- frozen at activation: the "original commitment"
  baseline_at      TIMESTAMPTZ,
  activated_at     TIMESTAMPTZ,
  paused_at        TIMESTAMPTZ,
  pause_total_days INT NOT NULL DEFAULT 0,
  closed_at        TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sourcing_plans_owner  ON sourcing_plans(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_sourcing_plans_status ON sourcing_plans(status);

CREATE TABLE IF NOT EXISTS sourcing_plan_channels (
  id              BIGSERIAL PRIMARY KEY,
  plan_id         BIGINT NOT NULL REFERENCES sourcing_plans(id) ON DELETE CASCADE,
  channel         TEXT NOT NULL,
  state           TEXT NOT NULL DEFAULT 'planned' CHECK (state IN ('planned','active','excluded')),
  excluded_reason TEXT,
  config          JSONB NOT NULL DEFAULT '{}',
  targets         JSONB NOT NULL DEFAULT '{}',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (plan_id, channel)
);

CREATE TABLE IF NOT EXISTS sourcing_commitments (
  id              BIGSERIAL PRIMARY KEY,
  plan_channel_id BIGINT NOT NULL REFERENCES sourcing_plan_channels(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL,
  subject_key     TEXT NOT NULL DEFAULT '',
  title           TEXT NOT NULL,
  cadence_days    INT,                                      -- NULL = one-time; else rolling due = last done + cadence
  due_at          TIMESTAMPTZ NOT NULL,
  last_done_at    TIMESTAMPTZ,
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','skipped','blocked')),
  meta            JSONB NOT NULL DEFAULT '{}',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (plan_channel_id, kind, subject_key)
);
CREATE INDEX IF NOT EXISTS idx_sourcing_commitments_due ON sourcing_commitments(due_at) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS sourcing_commitment_log (
  id            BIGSERIAL PRIMARY KEY,
  commitment_id BIGINT NOT NULL REFERENCES sourcing_commitments(id) ON DELETE CASCADE,
  done_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  was_due_at    TIMESTAMPTZ NOT NULL,
  done_by       UUID REFERENCES users(id),
  note          TEXT
);
CREATE INDEX IF NOT EXISTS idx_sourcing_commitment_log_done ON sourcing_commitment_log(done_at);

CREATE TABLE IF NOT EXISTS sourcing_evidence (
  id          BIGSERIAL PRIMARY KEY,
  log_id      BIGINT NOT NULL REFERENCES sourcing_commitment_log(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,        -- url | note | attestation | count | gmail | tagged_application | sheet_sync | reactivation_event
  ref         TEXT,
  source      TEXT NOT NULL CHECK (source IN ('auto','self')),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sourcing_exceptions (
  id                    BIGSERIAL PRIMARY KEY,
  plan_id               BIGINT NOT NULL REFERENCES sourcing_plans(id) ON DELETE CASCADE,
  channel               TEXT NOT NULL DEFAULT '*',          -- '*' = plan-level
  type                  TEXT NOT NULL,
  subject_key           TEXT NOT NULL DEFAULT '',           -- coarse: '' except BLOCKER_OVERDUE (the blocked exception's id) — NEVER per-prospect
  severity              INT  NOT NULL DEFAULT 0,
  is_shadow             BOOLEAN NOT NULL DEFAULT false,     -- provisional: dashboard only, no queue/HM/email
  status                TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','snoozed','blocked','resolved')),
  detected_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reopen_count          INT NOT NULL DEFAULT 0,
  evidence              JSONB NOT NULL DEFAULT '{}',        -- objective facts (counts/titles only — no prospect PII)
  owner_user_id         UUID REFERENCES users(id),          -- UNUSED since 2026-10-19 (see sourcing_plans.owner_user_id)
  resolution_path       TEXT CHECK (resolution_path IN ('catch_up','change_strategy','blocker','auto_cleared','role_closed')),
  reason                TEXT,
  corrective_action     TEXT,
  blocker_owner_user_id UUID REFERENCES users(id),
  blocker_due           DATE,
  snooze_until          DATE,
  resolved_at           TIMESTAMPTZ,
  resolved_by           UUID REFERENCES users(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sourcing_exceptions_live
  ON sourcing_exceptions (plan_id, channel, type, subject_key)
  WHERE status IN ('open','snoozed','blocked');
CREATE INDEX IF NOT EXISTS idx_sourcing_exceptions_status ON sourcing_exceptions(status);

CREATE TABLE IF NOT EXISTS sourcing_plan_changes (
  id       BIGSERIAL PRIMARY KEY,
  plan_id  BIGINT NOT NULL REFERENCES sourcing_plans(id) ON DELETE CASCADE,
  at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  by       UUID REFERENCES users(id),
  change   JSONB NOT NULL,
  reason   TEXT
);
CREATE INDEX IF NOT EXISTS idx_sourcing_plan_changes_plan ON sourcing_plan_changes(plan_id);

ALTER TABLE sourcing_settings        ENABLE ROW LEVEL SECURITY;
ALTER TABLE sourcing_plans           ENABLE ROW LEVEL SECURITY;
ALTER TABLE sourcing_plan_channels   ENABLE ROW LEVEL SECURITY;
ALTER TABLE sourcing_commitments     ENABLE ROW LEVEL SECURITY;
ALTER TABLE sourcing_commitment_log  ENABLE ROW LEVEL SECURITY;
ALTER TABLE sourcing_evidence        ENABLE ROW LEVEL SECURITY;
ALTER TABLE sourcing_exceptions      ENABLE ROW LEVEL SECURITY;
ALTER TABLE sourcing_plan_changes    ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS sourcing_plans_updated_at ON sourcing_plans;
CREATE TRIGGER sourcing_plans_updated_at BEFORE UPDATE ON sourcing_plans FOR EACH ROW EXECUTE FUNCTION update_updated_at();
DROP TRIGGER IF EXISTS sourcing_plan_channels_updated_at ON sourcing_plan_channels;
CREATE TRIGGER sourcing_plan_channels_updated_at BEFORE UPDATE ON sourcing_plan_channels FOR EACH ROW EXECUTE FUNCTION update_updated_at();
DROP TRIGGER IF EXISTS sourcing_commitments_updated_at ON sourcing_commitments;
CREATE TRIGGER sourcing_commitments_updated_at BEFORE UPDATE ON sourcing_commitments FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- ═════════════════════════════════════════════════════════════════════════════
-- VERIFICATION — run after applying, should return 39+ rows
-- ═════════════════════════════════════════════════════════════════════════════
-- SELECT table_name, column_name FROM information_schema.columns
-- WHERE table_schema='public' AND (
--   (table_name='candidates' AND column_name IN ('current_ctc_fixed','current_ctc_variable','current_esops','expected_ctc','notice_period_days','current_company','current_industry','current_designation','current_location','years_of_experience','resume_drive_link'))
--   OR (table_name='applications' AND (column_name='updated_at' OR column_name LIKE 'score_%'))
--   OR (table_name='roles' AND column_name IN ('new_or_replacement','vacancy_reason','appointment_type','qualification_required','requisition_source_row'))
--   OR (table_name='users' AND column_name IN ('google_id','avatar_url','auth_provider'))
-- ) ORDER BY table_name, column_name;

-- ─── Candidate gender auto-tag (2026-09-28) ───────────────────────────────────
-- Best-effort M/F tag, auto-computed server-side from full_name at candidate
-- creation via backend/src/utils/genderClassifier.ts (dictionary + suffix
-- heuristics, India-focused — see that file's own header for the research
-- and the deliberate choice to return NULL rather than force a guess on an
-- unrecognized or genuinely unisex name). NULL means "Unknown", a real,
-- filterable state, not an error — never coerced to M or F anywhere this is
-- read. Plain nullable/editable like any other candidate field, not a
-- read-only computed column, since HR can always correct a wrong auto-tag.
ALTER TABLE candidates ADD COLUMN IF NOT EXISTS gender TEXT CHECK (gender IN ('M','F'));

-- ─── Portfolio review — 9th ResumeIQ dimension (2026-09-30) ────────────────────
-- For roles flagged `portfolio_analysis_enabled` (Senior UX/Product Designer,
-- R007), the candidate's portfolio site(s) — extracted from the resume — are
-- opened in a real browser and reviewed by a vision model against the JD and
-- the hiring manager's 15 criteria (backend/src/services/portfolio/). The
-- result is a 9th ResumeIQ dimension (`score_portfolio`, folded into
-- `score_avg`/`ai_fit_score`) plus a structured review shown in the highlights.
--
-- Deliberately NOT part of the synchronous scoring request: it takes ~35-140s
-- per candidate, so the base 8-dimension score is written first and this runs
-- as a separate queued job that updates the score when it finishes.
-- `portfolio_analysis_status`: pending | running | completed | failed |
--   no_portfolio (no link in the resume, or none was really a portfolio) |
--   inaccessible (every portfolio was private/dead — the candidate's problem,
--   unlike `failed`, which is ours and retryable).
-- The bulky review JSON lives in its own table so `SELECT a.*` list queries
-- (Candidates, Scorecard Summary — up to 100+ rows) stay light.
ALTER TABLE roles ADD COLUMN IF NOT EXISTS portfolio_analysis_enabled BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE applications
  ADD COLUMN IF NOT EXISTS portfolio_urls            JSONB,
  ADD COLUMN IF NOT EXISTS portfolio_analysis_status TEXT,
  ADD COLUMN IF NOT EXISTS portfolio_analysis_error  TEXT,
  ADD COLUMN IF NOT EXISTS portfolio_started_at      TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS portfolio_analyzed_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS score_portfolio           INTEGER,
  ADD COLUMN IF NOT EXISTS score_portfolio_note      TEXT;

ALTER TABLE applications DROP CONSTRAINT IF EXISTS applications_portfolio_status_check;
ALTER TABLE applications ADD CONSTRAINT applications_portfolio_status_check
  CHECK (portfolio_analysis_status IS NULL OR portfolio_analysis_status IN
    ('pending','running','completed','failed','no_portfolio','inaccessible'));

CREATE TABLE IF NOT EXISTS portfolio_analyses (
  application_id TEXT PRIMARY KEY REFERENCES applications(id) ON DELETE CASCADE,
  analysis       JSONB NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── Sourcing workspace: per-role target, channel weekly tracker, advice cache (2026-10-21) ───
-- Additive and idempotent (safe to run on a database that already holds sourcing data). Nothing here changes an existing
-- constraint: a CLOSED channel is state='excluded' with closed_at set (the engine, queue and guards already treat 'excluded' as
-- "not in the plan", so a closed channel can never be chased by mistake); the API reports it as state 'closed'.
--   sourcing_plans.weekly_qualified_target  per-role target of qualified candidates in the last 7 days (NULL = the default for P0/P1, none for P2/P3)
--   sourcing_plan_channels.closed_*         Close Channel: when/who/why. The posting link, target and weekly results stay for the summary.
--   sourcing_plan_channels.tracker_anchor   first day of the channel's weekly tracker (LinkedIn / Naukri / Direct Outreach); NULL = not tracking
--   sourcing_channel_weeks                  one immutable row per FINISHED week of a tracked channel (target vs applications tagged with the channel)
--   sourcing_advice                         cached AI "next steps" for a plan, keyed by a hash of the facts it was written from
ALTER TABLE sourcing_plans
  ADD COLUMN IF NOT EXISTS weekly_qualified_target INT;
ALTER TABLE sourcing_plans DROP CONSTRAINT IF EXISTS sourcing_plans_weekly_qualified_target_check;
ALTER TABLE sourcing_plans
  ADD CONSTRAINT sourcing_plans_weekly_qualified_target_check CHECK (weekly_qualified_target IS NULL OR weekly_qualified_target BETWEEN 1 AND 500);

ALTER TABLE sourcing_plan_channels
  ADD COLUMN IF NOT EXISTS closed_at      TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS closed_by      UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS closed_reason  TEXT,
  ADD COLUMN IF NOT EXISTS tracker_anchor DATE;

CREATE TABLE IF NOT EXISTS sourcing_channel_weeks (
  id              BIGSERIAL PRIMARY KEY,
  plan_channel_id BIGINT NOT NULL REFERENCES sourcing_plan_channels(id) ON DELETE CASCADE,
  week_start      DATE NOT NULL,                       -- IST calendar dates, week_end inclusive
  week_end        DATE NOT NULL,
  target          INT  NOT NULL,
  actual          INT  NOT NULL,                       -- applications to the role tagged with this channel in the window (qualified + unqualified)
  qualified       INT  NOT NULL DEFAULT 0,
  partial         BOOLEAN NOT NULL DEFAULT false,      -- the channel was closed (or the role closed) before the week ended
  finalized_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (plan_channel_id, week_start)
);

CREATE TABLE IF NOT EXISTS sourcing_advice (
  plan_id      BIGINT PRIMARY KEY REFERENCES sourcing_plans(id) ON DELETE CASCADE,
  facts_hash   TEXT NOT NULL,
  source       TEXT NOT NULL CHECK (source IN ('ai','rules')),
  model        TEXT,
  advice       JSONB NOT NULL,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE sourcing_channel_weeks ENABLE ROW LEVEL SECURITY;
ALTER TABLE sourcing_advice        ENABLE ROW LEVEL SECURITY;

-- Data left behind by the first version of the tracker. Direct Outreach logged "weekly contacts" by hand — a count of outbound CONTACTS, which
-- is not what the weekly tracker measures (APPLICANTS who named the channel on the application form), so the old number is deliberately NOT
-- reused as the new target and no tracker is started on anyone's behalf. Instead:
--   1. the retired "log this week's contacts" task stops chasing (skipped; its completion log stays, the plan view no longer shows it), and a
--      first task of these channels that is still OPEN (created by the first version) is retitled to what the form now asks for;
--   2. every LIVE LinkedIn / Naukri/IIMjobs / Direct Outreach channel that has no weekly sourcing target gets its first task back —
--      "Log the … post (link and weekly sourcing target)", due in two days — so HR is asked once for the link and the target; completing it
--      (or adding both through "Edit target and link") starts the tracker. Without this such a channel would be live but never measured.
--      Each task handed back is written to the plan's history (type task_handed_back), so the timeline explains why a finished task is open again.
-- Idempotent: once the target exists (or the task was skipped by HR) neither statement matches again.
UPDATE sourcing_commitments SET status = 'skipped' WHERE kind = 'weekly_outbound' AND status = 'open';
UPDATE sourcing_commitments c
   SET title = CASE WHEN ch.channel = 'Direct Outreach' THEN 'Log the Direct Outreach campaign (link and weekly sourcing target)'
                    ELSE 'Log the ' || ch.channel || ' post (link and weekly sourcing target)' END
  FROM sourcing_plan_channels ch
 WHERE c.plan_channel_id = ch.id AND c.kind = 'activate_channel' AND c.status = 'open'
   AND ch.channel IN ('LinkedIn','Naukri/IIMjobs','Direct Outreach') AND c.title NOT LIKE 'Log the %';
WITH handed_back AS (
  UPDATE sourcing_commitments c
     SET status = 'open',
         title  = CASE WHEN ch.channel = 'Direct Outreach' THEN 'Log the Direct Outreach campaign (link and weekly sourcing target)'
                       ELSE 'Log the ' || ch.channel || ' post (link and weekly sourcing target)' END,
         due_at = (((NOW() AT TIME ZONE 'Asia/Kolkata')::date + 3)::timestamp AT TIME ZONE 'Asia/Kolkata') - INTERVAL '1 millisecond'
    FROM sourcing_plan_channels ch JOIN sourcing_plans p ON p.id = ch.plan_id
   WHERE c.plan_channel_id = ch.id AND c.kind = 'activate_channel' AND c.status = 'done'
     AND ch.channel IN ('LinkedIn','Naukri/IIMjobs','Direct Outreach') AND ch.state = 'active'
     AND ch.tracker_anchor IS NULL AND NOT (ch.targets ? 'weekly_target') AND p.status IN ('active','paused')
  RETURNING ch.plan_id AS plan_id, ch.channel AS channel, c.title AS title
)
INSERT INTO sourcing_plan_changes (plan_id, "by", change, reason, at)
SELECT plan_id, NULL, jsonb_build_object('type', 'task_handed_back', 'channel', channel, 'commitment', title),
       'Handed back by the weekly-tracker release: the tracker needs a post link and a weekly sourcing target for this live channel', NOW()
  FROM handed_back;

-- ─── Portfolio review kinds + the 'unreviewable' status (2026-10-22, R019 work-sample review) ───
-- roles.portfolio_review_kind picks WHICH review a role with portfolio_analysis_enabled gets: the designer portfolio
-- review (R007 — the default, so every role already flagged keeps its behaviour with no data change) or the marketing
-- work-sample review (R019, set by SQL like the flag itself — no API or UI toggle).
-- 'unreviewable' is the neutral outcome for work a machine cannot open (bot walls, social platforms, video-only links):
-- unlike 'inaccessible' it is never held against the candidate. Additive and idempotent.
-- Production order: apply this BEFORE deploying the code that writes the new status (the CHECK would reject it).
ALTER TABLE roles ADD COLUMN IF NOT EXISTS portfolio_review_kind TEXT NOT NULL DEFAULT 'design_portfolio';
ALTER TABLE roles DROP CONSTRAINT IF EXISTS roles_portfolio_review_kind_check;
ALTER TABLE roles ADD CONSTRAINT roles_portfolio_review_kind_check
  CHECK (portfolio_review_kind IN ('design_portfolio','marketing_work'));
ALTER TABLE applications DROP CONSTRAINT IF EXISTS applications_portfolio_status_check;
ALTER TABLE applications ADD CONSTRAINT applications_portfolio_status_check
  CHECK (portfolio_analysis_status IS NULL OR portfolio_analysis_status IN
    ('pending','running','completed','failed','no_portfolio','inaccessible','unreviewable'));

-- ─── Sourcing plan detailing (2026-11-13) — an ADDITIVE layer on the sourcing module ───
-- Adds: plan templates that pre-fill a draft plan, the per-role plan rows (channel / supporting-activity detail), the shared company
-- directory, the weekly outreach upload, the weekly check-in. NOTHING above is altered: the five channels, the form attribution
-- (applications.sub_source / normalizeSourceTag), the weekly tracker and sourcing_exceptions are untouched (new alert types are plain
-- TEXT values in sourcing_exceptions.type, which has no CHECK). All IF NOT EXISTS, RLS on with no policies, like the other sourcing_* tables.
-- Spec: docs/SourcingPlanDetailing_Spec.md
CREATE TABLE IF NOT EXISTS sourcing_templates (
  id                      BIGSERIAL PRIMARY KEY,
  key                     TEXT NOT NULL UNIQUE,
  name                    TEXT NOT NULL,
  description             TEXT,
  match_rules             JSONB NOT NULL DEFAULT '{}',     -- {keywords:[...], priorities:[...]} — see utils/sourcingTemplateMatch.ts
  weekly_qualified_target NUMERIC(5,2),                    -- may be fractional in the source workbook; rounded when applied to a plan
  job_titles              TEXT[] NOT NULL DEFAULT '{}',
  company_lists           TEXT[] NOT NULL DEFAULT '{}',    -- names of sourcing_company_lists
  channel_rows            JSONB NOT NULL DEFAULT '[]',     -- [{workbook_channel, platform, status, owner_label, tracked_as, weekly_work, work_unit, ...}]
  is_active               BOOLEAN NOT NULL DEFAULT true,
  updated_by              UUID REFERENCES users(id),
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sourcing_company_lists (
  id         BIGSERIAL PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE,                         -- e.g. 'Water – Bangalore'
  segment_group TEXT,                                      -- 'Water and wastewater' | 'SaaS / IoT'
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS sourcing_companies (
  id               BIGSERIAL PRIMARY KEY,
  name             TEXT NOT NULL,
  name_key         TEXT NOT NULL UNIQUE,                   -- normalised (no Ltd/Pvt/punctuation) — one record per company
  segment          TEXT,
  size             TEXT,
  cities           TEXT[] NOT NULL DEFAULT '{}',
  what_they_do     TEXT,
  source_url       TEXT,
  notes            TEXT,
  legacy_contacted BOOLEAN NOT NULL DEFAULT false,         -- the workbook's "Already contacted" — informational; contact history is system-filled
  excluded         BOOLEAN NOT NULL DEFAULT false,
  excluded_reason  TEXT,
  last_checked_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by       UUID REFERENCES users(id),
  updated_by       UUID REFERENCES users(id),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS sourcing_company_list_members (
  list_id    BIGINT NOT NULL REFERENCES sourcing_company_lists(id) ON DELETE CASCADE,
  company_id BIGINT NOT NULL REFERENCES sourcing_companies(id) ON DELETE CASCADE,
  PRIMARY KEY (list_id, company_id)
);
CREATE INDEX IF NOT EXISTS idx_sourcing_company_members_company ON sourcing_company_list_members(company_id);

CREATE TABLE IF NOT EXISTS sourcing_plan_details (
  plan_id          BIGINT PRIMARY KEY REFERENCES sourcing_plans(id) ON DELETE CASCADE,
  template_key     TEXT,
  job_titles       TEXT[] NOT NULL DEFAULT '{}',
  company_list_ids BIGINT[] NOT NULL DEFAULT '{}',          -- plans pick companies from the directory; they never keep their own copy
  target_date      DATE,
  prefilled_at     TIMESTAMPTZ,
  updated_by       UUID REFERENCES users(id),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- One row per line of the plan as the recruiter reviews it. mapped_channels says which of the FIVE channels it is carried by (empty = a
-- supporting activity with no automatic performance tracking: Network, Community, Talent pool, Database search, Campus alumni…).
CREATE TABLE IF NOT EXISTS sourcing_plan_rows (
  id               BIGSERIAL PRIMARY KEY,
  plan_id          BIGINT NOT NULL REFERENCES sourcing_plans(id) ON DELETE CASCADE,
  position         INT NOT NULL DEFAULT 0,
  workbook_channel TEXT NOT NULL,                           -- the plan's own label: Outbound, Job portal, Referrals, Talent pool, Campus …
  mapped_channels  TEXT[] NOT NULL DEFAULT '{}',
  platform         TEXT,
  status           TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live','backup','not_used')),
  owner_label      TEXT,                                    -- a LABEL (Recruiter / Hiring manager / Founder / HR lead) — ownership stays the HR persona
  tracked_as       TEXT CHECK (tracked_as IS NULL OR tracked_as IN ('count','yes_no')),
  weekly_work      NUMERIC(8,2),
  work_unit        TEXT,
  expected_applicants NUMERIC(8,2),
  expected_qualified  NUMERIC(8,2),
  start_condition  TEXT,
  first_task       TEXT,
  repeats          TEXT,
  reason           TEXT,                                    -- why a row is Not used
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sourcing_plan_rows_plan ON sourcing_plan_rows(plan_id);

CREATE TABLE IF NOT EXISTS sourcing_checkins (
  plan_id      BIGINT NOT NULL REFERENCES sourcing_plans(id) ON DELETE CASCADE,
  week_start   DATE NOT NULL,                               -- the Monday (IST) of the week the check-in is for
  answers      JSONB NOT NULL DEFAULT '{}',                 -- {post_refreshed, referral_push, agency_followup, outreach_uploaded}: 'yes' | 'no' | absent
  blocker_text TEXT,
  submitted_by UUID REFERENCES users(id),
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (plan_id, week_start)
);

CREATE TABLE IF NOT EXISTS sourcing_outreach_uploads (
  id            BIGSERIAL PRIMARY KEY,
  uploaded_by   UUID REFERENCES users(id),
  uploaded_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  filename      TEXT,
  rows_total    INT NOT NULL DEFAULT 0,
  rows_new      INT NOT NULL DEFAULT 0,
  rows_followup INT NOT NULL DEFAULT 0,
  rows_merged   INT NOT NULL DEFAULT 0,
  rows_rejected INT NOT NULL DEFAULT 0,
  rejected      JSONB NOT NULL DEFAULT '[]',                -- [{row, reason}] (capped) — no profile data
  role_ids      TEXT[] NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS sourcing_outreach_people (
  id              BIGSERIAL PRIMARY KEY,
  role_id         TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  profile_key     TEXT NOT NULL,                            -- normalised profile link: one person per (role, profile)
  profile_link    TEXT NOT NULL,
  company_text    TEXT NOT NULL,
  company_id      BIGINT REFERENCES sourcing_companies(id) ON DELETE SET NULL,
  job_title       TEXT,
  first_contacted DATE,                                     -- NULL = found, not yet messaged
  last_contacted  DATE,
  followups       INT NOT NULL DEFAULT 0,
  status          TEXT,
  next_followup   DATE,
  outcome         TEXT,
  replied         BOOLEAN NOT NULL DEFAULT false,
  qualified       BOOLEAN NOT NULL DEFAULT false,
  upload_id       BIGINT REFERENCES sourcing_outreach_uploads(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (role_id, profile_key)
);
CREATE INDEX IF NOT EXISTS idx_sourcing_outreach_people_role ON sourcing_outreach_people(role_id);
CREATE INDEX IF NOT EXISTS idx_sourcing_outreach_people_company ON sourcing_outreach_people(company_id);

ALTER TABLE sourcing_templates             ENABLE ROW LEVEL SECURITY;
ALTER TABLE sourcing_company_lists         ENABLE ROW LEVEL SECURITY;
ALTER TABLE sourcing_companies             ENABLE ROW LEVEL SECURITY;
ALTER TABLE sourcing_company_list_members  ENABLE ROW LEVEL SECURITY;
ALTER TABLE sourcing_plan_details          ENABLE ROW LEVEL SECURITY;
ALTER TABLE sourcing_plan_rows             ENABLE ROW LEVEL SECURITY;
ALTER TABLE sourcing_checkins              ENABLE ROW LEVEL SECURITY;
ALTER TABLE sourcing_outreach_uploads      ENABLE ROW LEVEL SECURITY;
ALTER TABLE sourcing_outreach_people       ENABLE ROW LEVEL SECURITY;
DROP TRIGGER IF EXISTS sourcing_templates_updated_at ON sourcing_templates;
CREATE TRIGGER sourcing_templates_updated_at BEFORE UPDATE ON sourcing_templates FOR EACH ROW EXECUTE FUNCTION update_updated_at();
DROP TRIGGER IF EXISTS sourcing_companies_updated_at ON sourcing_companies;
CREATE TRIGGER sourcing_companies_updated_at BEFORE UPDATE ON sourcing_companies FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- ─── Restricted roles (2026-12) ──────────────────────────────────────────────────────────────────────────────────────
-- A restricted role (and everything tied to it) is visible ONLY to the users listed in role_access: persona never grants
-- access to it (HR, Leadership, Super Admin and a named Hiring Manager included). Enforced server-side (middleware/auth.ts
-- computes req.hiddenRoleIds from these two objects). The flag and the list are set by SQL only: no API accepts them.
-- Additive and inert: every role defaults to false and the table starts empty. A restricted role with an empty list is
-- visible to nobody (fail-safe). Keys are users.id, never name or e-mail (those go stale).
ALTER TABLE roles ADD COLUMN IF NOT EXISTS is_restricted BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_roles_restricted ON roles(id) WHERE is_restricted;
CREATE TABLE IF NOT EXISTS role_access (
  role_id    TEXT        NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  user_id    UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  granted_by UUID        REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (role_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_role_access_user ON role_access(user_id);
ALTER TABLE role_access ENABLE ROW LEVEL SECURITY;

-- ─── Role screening (2026-12, R0023 VP - B2B Sales) ──────────────────────────────────────────────────────────────────
-- roles.screening_profile names a ROLE-SPECIFIC screening that runs on top of the normal ResumeIQ score: an answer key for
-- the form's screening questions plus a "who we are not hiring" negative-marking list ('b2b_sales_leader' is the only one
-- today). NULL = no role screening, behaviour exactly as before. Set by SQL only (like portfolio_review_kind): no API accepts it.
-- applications.role_screening holds the versioned result (verdict per question, not-hiring hits, adjustment, caps, final score);
-- NULL until the screening has run. Additive and inert: nothing reads either column for a role without a profile.
-- Production order: apply this BEFORE deploying the code (it reads roles.screening_profile on the scoring path).
ALTER TABLE roles ADD COLUMN IF NOT EXISTS screening_profile TEXT;
ALTER TABLE roles DROP CONSTRAINT IF EXISTS roles_screening_profile_check;
ALTER TABLE roles ADD CONSTRAINT roles_screening_profile_check
  CHECK (screening_profile IS NULL OR screening_profile IN ('b2b_sales_leader'));
ALTER TABLE applications ADD COLUMN IF NOT EXISTS role_screening JSONB;
