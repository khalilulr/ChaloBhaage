import { ulid } from 'ulid';

/** Generates a prefixed ULID for each entity type. */
export const generateId = {
  admin: () => `adm_${ulid()}`,
  session: () => `asess_${ulid()}`,
  audit: () => `aud_${ulid()}`,
  event: () => `ev_${ulid()}`,
} as const;
