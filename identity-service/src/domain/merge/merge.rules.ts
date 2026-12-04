import { ErrorCode } from '../../common/errors/error-codes';

export interface MergeGuestTarget {
  id: string;
  status: string;
  mergedInto?: string | null;
}

export type MergeEligibilityResult =
  | { eligible: true }
  | { eligible: false; code: ErrorCode; message: string };

/**
 * Pure domain logic checking if a guest can be merged into a user account.
 * Enforces the Merge security rule:
 * 1. Caller MUST supply a valid guest Bearer token.
 * 2. Token subject type MUST be 'guest'.
 * 3. Token sub MUST match the merge_guest_id.
 * 4. Guest record status MUST NOT be 'merged' -> GUEST_ALREADY_MERGED (409).
 * 5. Guest record status MUST NOT be 'expired' -> GUEST_NOT_FOUND (404).
 * 6. Guest record status MUST be 'active'.
 */
export function checkMergeEligibility(
  guest: MergeGuestTarget | null,
  requestingSubjectId: string | null | undefined,
  requestingSubjectType: string | null | undefined,
): MergeEligibilityResult {
  if (!requestingSubjectId || !requestingSubjectType) {
    return {
      eligible: false,
      code: ErrorCode.GUEST_TOKEN_MISMATCH,
      message: 'Merge requires the guest bearer token in Authorization header',
    };
  }

  if (requestingSubjectType !== 'guest') {
    return {
      eligible: false,
      code: ErrorCode.GUEST_TOKEN_MISMATCH,
      message: 'Bearer token provided for merge is not a guest token',
    };
  }

  if (!guest) {
    return {
      eligible: false,
      code: ErrorCode.GUEST_NOT_FOUND,
      message: 'Guest account not found',
    };
  }

  if (requestingSubjectId !== guest.id) {
    return {
      eligible: false,
      code: ErrorCode.GUEST_TOKEN_MISMATCH,
      message: 'Bearer token does not match the requested merge_guest_id',
    };
  }

  if (guest.status === 'merged') {
    return {
      eligible: false,
      code: ErrorCode.GUEST_ALREADY_MERGED,
      message: 'Guest account has already been merged into an account',
    };
  }

  if (guest.status === 'expired') {
    return {
      eligible: false,
      code: ErrorCode.GUEST_NOT_FOUND,
      message: 'Guest account has expired and cannot be merged',
    };
  }

  if (guest.status !== 'active') {
    return {
      eligible: false,
      code: ErrorCode.GUEST_NOT_FOUND,
      message: `Guest account is inactive (status: ${guest.status})`,
    };
  }

  return { eligible: true };
}
