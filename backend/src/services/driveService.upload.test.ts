// uploadJdPdf: the domain-wide reader permission every JD gets, and what a RESTRICTED role's JD gets instead (per-user readers only, no
// domain permission, refused before any upload when there is nobody to share it with, removed again if a grant fails). Drive is faked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const g = vi.hoisted(() => ({
  created: [] as Array<{ name: string; parents: string[] }>,
  permissions: [] as Array<Record<string, unknown>>,
  deleted: [] as string[],
  failPermissionFor: null as string | null,
  noId: false,
  failDelete: false,
}));
vi.mock('./googleAuth.js', () => ({ getGoogleCredentials: () => ({ client_email: 'sa@example.iam', private_key: 'k' }) }));
vi.mock('googleapis', () => ({
  google: {
    auth: { GoogleAuth: class {}, JWT: class {} },
    drive: () => ({
      files: {
        create: async (p: { requestBody: { name: string; parents: string[] } }) => {
          g.created.push({ name: p.requestBody.name, parents: p.requestBody.parents });
          return { data: g.noId ? {} : { id: 'FILE1', webViewLink: 'https://drive.example.test/file/FILE1' } };
        },
        delete: async (p: { fileId: string }) => { if (g.failDelete) throw new Error('delete refused'); g.deleted.push(p.fileId); return {}; },
      },
      permissions: {
        create: async (p: { requestBody: Record<string, unknown> }) => {
          if (g.failPermissionFor && p.requestBody.emailAddress === g.failPermissionFor) throw new Error('permission refused');
          g.permissions.push({ ...p.requestBody, ...(('sendNotificationEmail' in p) ? { sendNotificationEmail: (p as { sendNotificationEmail: boolean }).sendNotificationEmail } : {}) });
          return {};
        },
      },
    }),
  },
}));

import { uploadJdPdf, normalizeRestrictedEmails } from './driveService.js';

const prevImpersonate = process.env.GOOGLE_DRIVE_IMPERSONATE_EMAIL;
beforeEach(() => {
  g.created.length = 0; g.permissions.length = 0; g.deleted.length = 0; g.failPermissionFor = null; g.noId = false; g.failDelete = false;
  process.env.GOOGLE_DRIVE_IMPERSONATE_EMAIL = 'drive-owner@example.test';
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  if (prevImpersonate === undefined) delete process.env.GOOGLE_DRIVE_IMPERSONATE_EMAIL; else process.env.GOOGLE_DRIVE_IMPERSONATE_EMAIL = prevImpersonate;
  vi.restoreAllMocks();
});

describe('uploadJdPdf without options (every ordinary role)', () => {
  it('shares with the whole digitalpaani.com domain as a reader, exactly as before', async () => {
    const out = await uploadJdPdf(Buffer.from('pdf'), 'DP_JD_R1_x.pdf', 'folder');
    expect(out).toEqual({ fileId: 'FILE1', webViewLink: 'https://drive.example.test/file/FILE1' });
    expect(g.created).toEqual([{ name: 'DP_JD_R1_x.pdf', parents: ['folder'] }]);
    expect(g.permissions).toEqual([{ type: 'domain', domain: 'digitalpaani.com', role: 'reader' }]);
  });

  it('an options object without restrictedEmails is the same thing', async () => {
    await uploadJdPdf(Buffer.from('pdf'), 'x.pdf', 'folder', {});
    expect(g.permissions).toEqual([{ type: 'domain', domain: 'digitalpaani.com', role: 'reader' }]);
  });
});

describe('uploadJdPdf with restrictedEmails (a restricted role)', () => {
  it('creates one reader permission per person, with no notification mail, and NEVER a domain permission', async () => {
    await uploadJdPdf(Buffer.from('pdf'), 'DP_JD_R0023.pdf', 'folder', { restrictedEmails: ['Aaron@Example.test', ' mansi@example.test ', 'aaron@example.test'] });
    expect(g.permissions).toEqual([
      { type: 'user', emailAddress: 'aaron@example.test', role: 'reader', sendNotificationEmail: false },
      { type: 'user', emailAddress: 'mansi@example.test', role: 'reader', sendNotificationEmail: false },
    ]);
    expect(g.permissions.some(p => p.type === 'domain' || p.type === 'anyone')).toBe(false);
    expect(g.deleted).toEqual([]);
  });

  it.each([[[]], [['', '   ', 'not-an-address', 'a@b']]])('with no usable address (%j) nothing is uploaded and nothing is shared: it throws first', async emails => {
    await expect(uploadJdPdf(Buffer.from('pdf'), 'x.pdf', 'folder', { restrictedEmails: emails })).rejects.toThrow(/no valid address/);
    expect(g.created).toEqual([]);
    expect(g.permissions).toEqual([]);
  });

  it('if a grant fails the new file is deleted and the error is thrown — a half-shared file is never left, and the domain is never the fallback', async () => {
    g.failPermissionFor = 'mansi@example.test';
    await expect(uploadJdPdf(Buffer.from('pdf'), 'x.pdf', 'folder', { restrictedEmails: ['aaron@example.test', 'mansi@example.test'] })).rejects.toThrow('permission refused');
    expect(g.deleted).toEqual(['FILE1']);
    expect(g.permissions.some(p => p.type === 'domain')).toBe(false);
  });

  it('a failed clean-up delete does not hide the real error (it is logged)', async () => {
    g.failPermissionFor = 'aaron@example.test'; g.failDelete = true;
    await expect(uploadJdPdf(Buffer.from('pdf'), 'x.pdf', 'folder', { restrictedEmails: ['aaron@example.test'] })).rejects.toThrow('permission refused');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Could not remove FILE1'), 'delete refused');
  });
});

describe('normalizeRestrictedEmails', () => {
  it('trims, lower-cases, de-duplicates and drops anything that is not an address, keeping the first-seen order', () => {
    expect(normalizeRestrictedEmails([' B@x.test', 'a@x.test', 'b@X.test', '', 'nope', 'two words@x.test', 'a@b'])).toEqual(['b@x.test', 'a@x.test']);
    expect(normalizeRestrictedEmails([])).toEqual([]);
    expect(normalizeRestrictedEmails([null as unknown as string, undefined as unknown as string])).toEqual([]);
  });
});
