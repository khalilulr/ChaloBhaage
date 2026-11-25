import { ulid } from 'ulid';

/** Generate a prefixed ULID. */
export function generateId(prefix: string): string {
  return `${prefix}${ulid()}`;
}

/** Activity IDs: a_<ULID> */
export const generateActivityId = (): string => generateId('a_');

/** Outbox / event IDs: ev_<ULID> */
export const generateEventId = (): string => generateId('ev_');
