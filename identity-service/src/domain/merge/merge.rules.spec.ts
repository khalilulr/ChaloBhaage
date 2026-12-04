import { checkMergeEligibility, MergeGuestTarget } from './merge.rules';
import { ErrorCode } from '../../common/errors/error-codes';

describe('checkMergeEligibility', () => {
  const activeGuest: MergeGuestTarget = {
    id: 'g_01HX9',
    status: 'active',
  };

  it('should return eligible: true when token matches active guest', () => {
    const result = checkMergeEligibility(activeGuest, 'g_01HX9', 'guest');
    expect(result.eligible).toBe(true);
  });

  it('should return GUEST_TOKEN_MISMATCH when no requesting token is provided', () => {
    const result = checkMergeEligibility(activeGuest, null, null);
    expect(result.eligible).toBe(false);
    if (!result.eligible) {
      expect(result.code).toBe(ErrorCode.GUEST_TOKEN_MISMATCH);
    }
  });

  it('should return GUEST_TOKEN_MISMATCH when bearer token is a user token', () => {
    const result = checkMergeEligibility(activeGuest, 'u_user123', 'user');
    expect(result.eligible).toBe(false);
    if (!result.eligible) {
      expect(result.code).toBe(ErrorCode.GUEST_TOKEN_MISMATCH);
    }
  });

  it('should return GUEST_TOKEN_MISMATCH when bearer token belongs to another guest', () => {
    const result = checkMergeEligibility(activeGuest, 'g_otherGuest', 'guest');
    expect(result.eligible).toBe(false);
    if (!result.eligible) {
      expect(result.code).toBe(ErrorCode.GUEST_TOKEN_MISMATCH);
      expect(result.message).toContain('does not match');
    }
  });

  it('should return GUEST_NOT_FOUND when guest record is not found', () => {
    const result = checkMergeEligibility(null, 'g_01HX9', 'guest');
    expect(result.eligible).toBe(false);
    if (!result.eligible) {
      expect(result.code).toBe(ErrorCode.GUEST_NOT_FOUND);
    }
  });

  it('should return GUEST_ALREADY_MERGED when guest is already merged', () => {
    const mergedGuest: MergeGuestTarget = {
      id: 'g_01HX9',
      status: 'merged',
      mergedInto: 'u_existingUser',
    };
    const result = checkMergeEligibility(mergedGuest, 'g_01HX9', 'guest');
    expect(result.eligible).toBe(false);
    if (!result.eligible) {
      expect(result.code).toBe(ErrorCode.GUEST_ALREADY_MERGED);
    }
  });

  it('should return GUEST_NOT_FOUND when guest is expired', () => {
    const expiredGuest: MergeGuestTarget = {
      id: 'g_01HX9',
      status: 'expired',
    };
    const result = checkMergeEligibility(expiredGuest, 'g_01HX9', 'guest');
    expect(result.eligible).toBe(false);
    if (!result.eligible) {
      expect(result.code).toBe(ErrorCode.GUEST_NOT_FOUND);
      expect(result.message).toContain('expired');
    }
  });

  it('should return GUEST_NOT_FOUND when guest has unknown or suspended status', () => {
    const suspendedGuest: MergeGuestTarget = {
      id: 'g_01HX9',
      status: 'suspended',
    };
    const result = checkMergeEligibility(suspendedGuest, 'g_01HX9', 'guest');
    expect(result.eligible).toBe(false);
    if (!result.eligible) {
      expect(result.code).toBe(ErrorCode.GUEST_NOT_FOUND);
      expect(result.message).toContain('inactive');
    }
  });
});
