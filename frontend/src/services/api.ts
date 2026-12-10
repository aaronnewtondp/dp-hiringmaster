import axios from 'axios';

/**
 * Local dev:  VITE_API_URL = http://localhost:4000/api  (set in docker-compose.yml)
 * Vercel:     VITE_API_URL = https://dp-hms-backend.vercel.app/api  (set in Vercel dashboard)
 */
const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || 'http://localhost:4000/api',
  headers: { 'Content-Type': 'application/json' },
});

// Attach JWT to every request
api.interceptors.request.use((config) => {
  const token = localStorage.getItem('hms_token');
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

// Sign-in calls answer 401 for a bad credential: that is not an expired session, so the Login page must get the error.
const SIGN_IN_PATHS = ['/auth/login', '/auth/google'];
const isSignInRequest = (url?: string) => {
  const path = (url ?? '').split('?')[0].replace(/\/+$/, '');
  return SIGN_IN_PATHS.includes(path);
};

// On 401 (other than a failed sign-in), clear auth and redirect to login
api.interceptors.response.use(
  (res) => res,
  (err) => {
    if (err.response?.status === 401 && !isSignInRequest(err.config?.url)) {
      localStorage.removeItem('hms_token');
      localStorage.removeItem('hms_user');
      window.location.href = '/login';
    }
    return Promise.reject(err);
  }
);

export default api;

// ─── Typed API helpers ────────────────────────────────────────────────────────
export const authApi = {
  login:           (email: string, password: string) => api.post('/auth/login', { email, password }),
  loginWithGoogle: (credential: string)              => api.post('/auth/google', { credential }),
  me:              ()                                => api.get('/auth/me'),
  logout:          ()                                => api.post('/auth/logout'),
};

export const rolesApi = {
  // string[] values (department/location/recruitment_mode/priority/status)
  // are serialized by axios in bracket form (`key[]=a&key[]=b`) and re-assembled
  // into an array by Express's default `qs` parser — same convention as
  // candidatesApi.list. api.test.ts pins the real wire format.
  list:          (params?: Record<string, string | string[]>) => api.get('/roles', { params }),
  get:           (id: string)                      => api.get(`/roles/${id}`),
  create:        (data: Record<string, unknown>)   => api.post('/roles', data),
  update:        (id: string, data: Record<string, unknown>) => api.patch(`/roles/${id}`, data),
  remove:        (id: string)                      => api.delete(`/roles/${id}`),
  editLog:       (id: string)                      => api.get(`/roles/${id}/edit-log`),
  activity:      (id: string)                      => api.get(`/roles/${id}/activity`),
  pipeline:      (id: string)                      => api.get(`/roles/${id}/pipeline`),
  compBenchmark: (id: string)                      => api.get(`/roles/${id}/comp-benchmark`),
  filterOptions: ()                                 => api.get('/roles/filter-options'),
  // Binary PDF response — responseType 'blob' is required for axios to hand
  // back a real Blob instead of trying (and failing) to parse it as JSON/text.
  closureSummaryPdf: (id: string)                  => api.get(`/roles/${id}/closure-summary.pdf`, { responseType: 'blob' }),
  regenerateJd:  (id: string)                       => api.post(`/roles/${id}/regenerate-jd`, {}),
  rerenderJd:    (id: string)                       => api.post(`/roles/${id}/rerender-jd`, {}),
};

export const candidatesApi = {
  // string[] values (e.g. `skills`) are serialized by axios in bracket form
  // (`key[]=a&key[]=b`) and re-assembled into an array by Express's default
  // `qs` parser.
  list:     (params?: Record<string, string | string[]>)  => api.get('/candidates', { params }),
  get:      (id: string)                       => api.get(`/candidates/${id}`),
  create:   (data: Record<string, unknown>)    => api.post('/candidates', data),
  update:   (id: string, data: Record<string, unknown>) => api.patch(`/candidates/${id}`, data),
  activity: (id: string)                       => api.get(`/candidates/${id}/activity`),
  linkRole: (id: string, data: { role_id: string; source_channel?: string }) => api.post(`/candidates/${id}/applications`, data),
  remove:   (id: string)                       => api.delete(`/candidates/${id}`),
  unmatched: (params?: Record<string, string>) => api.get('/candidates/unmatched', { params }),
};

export const applicationsApi = {
  // role_id is string[]-capable (Candidates page's Role filter) — same
  // bracket-form (`role_id[]=a&role_id[]=b`) convention as rolesApi.list/candidatesApi.list.
  list:            (params?: Record<string, string | string[]>)  => api.get('/applications', { params }),
  get:             (id: string)                       => api.get(`/applications/${id}`),
  advanceStage:    (id: string, newStage: string, opts?: { skipReason?: string; budgetExceptionReasonCat?: string; budgetExceptionReasonDetail?: string }) =>
    api.post(`/applications/${id}/stage`, {
      new_stage: newStage,
      skip_reason: opts?.skipReason,
      budget_exception_reason_cat: opts?.budgetExceptionReasonCat,
      budget_exception_reason_detail: opts?.budgetExceptionReasonDetail,
    }),
  updateStatus:    (id: string, data: Record<string, unknown>) => api.post(`/applications/${id}/status`, data),
  updateScreening: (id: string, status: string)       => api.post(`/applications/${id}/screening`, { new_screening_status: status }),
  updateNotes:     (id: string, data: Record<string, unknown>) => api.patch(`/applications/${id}/notes`, data),
  setFounderFlag:  (id: string, set: boolean, note?: string)   => api.post(`/applications/${id}/founder-flag`, { set, note }),
  retryScoring:    (id: string)                       => api.post(`/applications/${id}/retry-scoring`, {}),
  portfolioReview: (id: string)                       => api.get(`/applications/${id}/portfolio-analysis`),
  rerunPortfolio:  (id: string)                       => api.post(`/applications/${id}/portfolio-analysis`, {}),
  rerunRoleScreening: (id: string)                    => api.post(`/applications/${id}/role-screening`, {}),
};

export const interviewsApi = {
  list:             (applicationId: string)                      => api.get('/interviews', { params: { application_id: applicationId } }),
  schedule:         (data: Record<string, unknown>)              => api.post('/interviews', data),
  feedback:         (id: string, data: Record<string, unknown>)  => api.patch(`/interviews/${id}/feedback`, data),
  sendAssignment:   (id: string, data: Record<string, unknown>)  => api.post(`/interviews/${id}/assignment-send`, data),
  submitAssignment: (id: string, link: string)                   => api.post(`/interviews/${id}/assignment-submit`, { submission_link: link }),
};

export const dashboardApi = {
  get:            (params?: Record<string, string | string[]>) => api.get('/dashboard', { params }),
  pending:        () => api.get('/dashboard/pending'),
  // Lightweight sibling of `get` — only the Hiring Funnel Snapshot section's
  // own data, not the whole dashboard payload (see backend/src/routes/
  // dashboard.ts's RCA comment on the route this hits).
  funnelSnapshot: (params?: Record<string, string | string[]>) => api.get('/dashboard/funnel-snapshot', { params }),
  slaByRole:      (params?: Record<string, string | string[]>) => api.get('/dashboard/sla-by-role', { params }),
};

// Sourcing Execution & Accountability (backend/src/routes/sourcing.ts). Every GET answers `{ enabled:false }` while the
// module is switched off — callers hide themselves rather than treating that as an error.
export const sourcingApi = {
  status:            ()                                              => api.get('/sourcing/status'),
  people:            ()                                              => api.get('/sourcing/people'),
  plan:              (roleId: string)                                => api.get(`/sourcing/plans/${roleId}`),
  activate:          (planId: string, data: Record<string, unknown>) => api.post(`/sourcing/plans/${planId}/activate`, data),
  updatePlan:        (planId: string, data: Record<string, unknown>) => api.patch(`/sourcing/plans/${planId}`, data),
  // The channel goes in the body: "Naukri/IIMjobs" contains a slash.
  setChannel:        (planId: string, data: Record<string, unknown>) => api.put(`/sourcing/plans/${planId}/channel`, data),
  completeCommitment:(id: string, data: Record<string, unknown>)     => api.post(`/sourcing/commitments/${id}/complete`, data),
  skipCommitment:    (id: string, reason: string)                    => api.post(`/sourcing/commitments/${id}/skip`, { reason }),
  reopenCommitment:  (id: string)                                    => api.post(`/sourcing/commitments/${id}/reopen`, {}),
  resolveException:  (id: string, data: Record<string, unknown>)     => api.post(`/sourcing/exceptions/${id}/resolve`, data),
  workspace:         ()                                              => api.get('/sourcing/workspace'),
  // AI next steps (cached on the server). `refresh` asks for a new one — the server allows that at most once a minute.
  advice:            (roleId: string, refresh = false)               => api.get(`/sourcing/plans/${roleId}/advice`, { params: refresh ? { refresh: '1' } : undefined }),
  closeChannel:      (planId: string, channel: string, reason: string) => api.post(`/sourcing/plans/${planId}/channel/close`, { channel, reason }),
  reopenChannel:     (planId: string, channel: string)               => api.post(`/sourcing/plans/${planId}/channel/reopen`, { channel }),
  updateChannel:     (planId: string, data: Record<string, unknown>) => api.patch(`/sourcing/plans/${planId}/channel-settings`, data),
  queue:             ()                                              => api.get('/sourcing/queue'),
  dashboard:         (params?: Record<string, string | string[]>)    => api.get('/dashboard/sourcing', { params }),
  // Plan detailing — templates, the plan's lines, check-in, outreach upload, overview, company directory (backend/src/routes/sourcingDetail.ts)
  detail:            (roleId: string)                                => api.get(`/sourcing/plans/${roleId}/detail`),
  saveDetail:        (planId: string, data: Record<string, unknown>) => api.patch(`/sourcing/plans/${planId}/detail`, data),
  templates:         ()                                              => api.get('/sourcing/templates'),
  applyTemplate:     (planId: string, template_key: string)          => api.post(`/sourcing/plans/${planId}/template`, { template_key }),
  checkin:           (planId: string, data: Record<string, unknown>) => api.post(`/sourcing/plans/${planId}/checkin`, data),
  uploadOutreach:    (csv: string, filename: string)                 => api.post('/sourcing/outreach/upload', { csv, filename }),
  reminders:         ()                                              => api.get('/sourcing/reminders'),
  overview:          ()                                              => api.get('/sourcing/overview'),
  companyLists:      ()                                              => api.get('/sourcing/company-lists'),
  companies:         (params?: Record<string, string>)               => api.get('/sourcing/companies', { params }),
  company:           (id: string)                                    => api.get(`/sourcing/companies/${id}`),
  addCompany:        (data: Record<string, unknown>)                 => api.post('/sourcing/companies', data),
  editCompany:       (id: string, data: Record<string, unknown>)     => api.patch(`/sourcing/companies/${id}`, data),
  excludeCompany:    (id: string, excluded: boolean, reason?: string) => api.post(`/sourcing/companies/${id}/exclude`, { excluded, reason }),
  checkedCompany:    (id: string)                                    => api.post(`/sourcing/companies/${id}/checked`, {}),
  deleteCompany:     (id: string)                                    => api.delete(`/sourcing/companies/${id}`),
  importCompanies:   (csv: string)                                   => api.post('/sourcing/companies/import', { csv }),
};

export const refChecksApi = {
  list:   (applicationId: string)         => api.get('/ref-checks', { params: { application_id: applicationId } }),
  create: (data: Record<string, unknown>) => api.post('/ref-checks', data),
};

export const usersApi = {
  list:   ()                                            => api.get('/users'),
  create: (data: Record<string, unknown>)               => api.post('/users', data),
  update: (id: string, data: Record<string, unknown>)   => api.patch(`/users/${id}`, data),
};

export const agenciesApi = {
  list:   ()                                          => api.get('/agencies'),
  get:    (id: string)                                => api.get(`/agencies/${id}`),
  create: (data: Record<string, unknown>)             => api.post('/agencies', data),
  update: (id: string, data: Record<string, unknown>) => api.patch(`/agencies/${id}`, data),
};
