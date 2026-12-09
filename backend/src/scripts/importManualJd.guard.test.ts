// importManualJd.ts uploads with the domain-wide reader, so it must refuse a restricted role before touching Drive.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  queryOne: vi.fn(), query: vi.fn(), uploadJdPdf: vi.fn(), extractPdfText: vi.fn(), end: vi.fn(),
}));

vi.mock('dotenv/config', () => ({}));
vi.mock('../db/index.js', () => ({ query: h.query, queryOne: h.queryOne, pool: { end: h.end } }));
vi.mock('../services/driveService.js', () => ({ uploadJdPdf: h.uploadJdPdf, extractPdfText: h.extractPdfText }));
vi.mock('../services/jdContent.js', () => ({ extractJdContentFromText: vi.fn() }));
vi.mock('../services/pdf/socialJd.js', () => ({ renderSocialJd: vi.fn() }));
vi.mock('fs', async () => {
  const real = await vi.importActual<typeof import('fs')>('fs');
  return { ...real, default: { ...real, readFileSync: () => Buffer.from('%PDF-1.4') } };
});

async function run(role: Record<string, unknown> | null): Promise<void> {
  vi.resetModules();
  h.queryOne.mockResolvedValue(role);
  process.argv = ['node', 'importManualJd.ts', '/tmp/x.pdf', 'R0023'];
  process.env.DRIVE_JD_FOLDER_ID = 'folder';
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  await import('./importManualJd.js');
  await vi.waitFor(() => expect(h.end).toHaveBeenCalled());
}

describe('importManualJd.ts and restricted roles', () => {
  beforeEach(() => { vi.restoreAllMocks(); h.queryOne.mockReset(); h.query.mockReset(); h.uploadJdPdf.mockReset(); h.extractPdfText.mockReset(); h.end.mockReset(); process.exitCode = undefined; });

  it('refuses a restricted role before any upload or write', async () => {
    await run({ id: 'R0023', title: 'VP - B2B Sales', is_restricted: true });
    expect(h.uploadJdPdf).not.toHaveBeenCalled();
    expect(h.query).not.toHaveBeenCalled();
    expect((console.error as unknown as ReturnType<typeof vi.fn>).mock.calls.flat().join(' ')).toMatch(/restricted role/);
    process.exitCode = undefined;
  });

  it('positive control: an ordinary role gets past the guard and reaches the upload', async () => {
    h.uploadJdPdf.mockResolvedValue({ id: 'f', webViewLink: 'l' });
    h.extractPdfText.mockResolvedValue('');          // stops right after the upload, at the empty-text abort
    await run({ id: 'R0001', title: 'Some Role', is_restricted: false });
    expect(h.uploadJdPdf).toHaveBeenCalledTimes(1);
    process.exitCode = undefined;
  });
});
