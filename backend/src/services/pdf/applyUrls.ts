/**
 * Per-role application-form links printed in the two JD PDFs.
 *
 * Every role prints the two global defaults from theme.ts (the long-form JD's footer link and the social JD's apply bar), exactly as
 * before. A role listed in ROLE_APPLY_URLS prints its own form link in BOTH files instead (one new Google Form per role, 2026-12:
 * R0023 "VP - B2B Sales"). The map is keyed on the role id and is code, not data, on purpose: no API or form can change it.
 */
import { APPLICATION_FORM_URL, SOCIAL_APPLY_URL } from './theme.js';

export const ROLE_APPLY_URLS: Readonly<Record<string, string>> = {
  R0023: 'https://forms.gle/ssHgDgvfiHG1nR1TA',
};

export interface ApplyUrls { longForm: string; social: string }

export function applyUrlsFor(roleId: string | null | undefined): ApplyUrls {
  const own = roleId ? ROLE_APPLY_URLS[roleId] : undefined;
  return own ? { longForm: own, social: own } : { longForm: APPLICATION_FORM_URL, social: SOCIAL_APPLY_URL };
}

/** The long-form footer sentence for a given link; for the default link it is exactly theme.ts's LONG_JD_FOOTER_NOTE. */
export function longJdFooterNote(url: string): string {
  return `Interested? Fill the Google form link to apply — <b>${url}</b>`;
}
