// LIGHT. Which role-specific screening (if any) a role gets. roles.screening_profile is set by SQL only; a missing or unknown value means none.
import type { Role } from '../../types/index.js';
import { PROFILE_ID } from './b2bSalesLeader.js';
import type { ScreeningProfileId } from './types.js';

export function screeningProfileFor(role: Pick<Role, 'screening_profile'> | null | undefined): ScreeningProfileId | null {
  return role?.screening_profile === PROFILE_ID ? PROFILE_ID : null;
}
