import { describe, it, expect, vi } from 'vitest';
import { applyUrlsFor, ROLE_APPLY_URLS, longJdFooterNote } from './applyUrls.js';
import { APPLICATION_FORM_URL, SOCIAL_APPLY_URL, LONG_JD_FOOTER_NOTE } from './theme.js';
import { renderLongFormJd } from './longFormJd.js';
import { renderSocialJd } from './socialJd.js';
import { SOCIAL_FIXTURES } from './socialJd.fixtures.js';
import { extractPdfText } from '../driveService.js';
import { Role } from '../../types/index.js';
import { JdContent } from '../jdContent.js';

vi.setConfig({ testTimeout: 30_000 });

// The application-form link printed in the two JD PDFs is per role: every role prints the two global defaults exactly as before,
// R0023 (VP - B2B Sales) prints its own new form in BOTH files (footer text, social bar text AND the social bar's hyperlink).

const NEW_URL = 'https://forms.gle/ssHgDgvfiHG1nR1TA';
const squash = (s: string) => s.replace(/\s+/g, '');
const role = (id: string): Role => ({ id, title: 'VP - B2B Sales', department: 'Sales & Growth', location: 'Gurgaon', employment_type: 'Full-Time / Permanent', yoe_required: '12-18 years' } as unknown as Role);
const content = SOCIAL_FIXTURES.R019.content as JdContent;
const full = (): JdContent => ({
  ...content, variant: 'infra', aboutRoleParagraph: 'About.', highlightQuote: null, keyResponsibilities: ['One'], mustHaves: ['Must'], goodToHaves: ['Good'], goodToHaveLabel: 'Good to Have',
  whyJoinUs: ['pay', 'impact', 'growth', 'team'].map(k => ({ iconKey: k, title: k, description: 'Reason.', isGreen: false })),
} as unknown as JdContent);

describe('applyUrlsFor', () => {
  it('R0023 has its own link, both files; every other role (and a missing id) keeps today\'s two defaults', () => {
    expect(applyUrlsFor('R0023')).toEqual({ longForm: NEW_URL, social: NEW_URL });
    for (const id of ['R019', 'R007', 'R0022', 'R900', '', null, undefined]) expect(applyUrlsFor(id)).toEqual({ longForm: APPLICATION_FORM_URL, social: SOCIAL_APPLY_URL });
  });
  it('the map holds exactly one role today and the defaults are the old constants', () => {
    expect(Object.keys(ROLE_APPLY_URLS)).toEqual(['R0023']);
    expect(APPLICATION_FORM_URL).toBe('https://forms.gle/nxMot1ixC6oF5MEa9');
    expect(SOCIAL_APPLY_URL).toBe('https://forms.gle/boTsnrtPUt5WZ7Y49');
  });
  it('the footer sentence for the default link is exactly the old constant', () => {
    expect(longJdFooterNote(APPLICATION_FORM_URL)).toBe(LONG_JD_FOOTER_NOTE);
  });
});

describe('rendered PDFs', () => {
  it('R0023 long-form prints the new link and not the old one', async () => {
    const t = squash(await extractPdfText(await renderLongFormJd(role('R0023'), full())));
    expect(t).toContain(squash(NEW_URL));
    expect(t).not.toContain(squash(APPLICATION_FORM_URL));
    expect(t).not.toContain(squash(SOCIAL_APPLY_URL));
  });
  it('R0023 social prints the new link, links to it, and has no trace of either old one', async () => {
    const pdf = await renderSocialJd(role('R0023'), content);
    const raw = pdf.toString('latin1');
    expect(raw).toContain(`(${NEW_URL})`);
    expect(raw).not.toContain(SOCIAL_APPLY_URL);
    expect(raw).not.toContain(APPLICATION_FORM_URL);
    const t = squash(await extractPdfText(pdf));
    expect(t).toContain(squash(NEW_URL.replace('https://', '')));
    expect(t).not.toContain('boTsnrtPUt5WZ7Y49');
  });
  it('any other role still prints the old links and never the new one', async () => {
    const lt = squash(await extractPdfText(await renderLongFormJd(role('R900'), full())));
    expect(lt).toContain(squash(APPLICATION_FORM_URL));
    expect(lt).not.toContain('ssHgDgvfiHG1nR1TA');
    const social = await renderSocialJd(role('R900'), content);
    expect(social.toString('latin1')).toContain(`(${SOCIAL_APPLY_URL})`);
    expect(social.toString('latin1')).not.toContain('ssHgDgvfiHG1nR1TA');
  });
});
