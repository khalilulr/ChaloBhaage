import { ulid } from 'ulid';

/** Generates a prefixed ULID for each entity type. */
export const generateId = {
  user: () => `u_${ulid()}`,
  guest: () => `g_${ulid()}`,
  session: () => `sess_${ulid()}`,
  event: () => `ev_${ulid()}`,
  merge: () => `mr_${ulid()}`,
  export: () => `ex_${ulid()}`,
  passwordReset: () => `prt_${ulid()}`,
} as const;
