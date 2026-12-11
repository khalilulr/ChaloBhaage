import { ulid } from 'ulid';

export function generateAuditId(): string {
  return `au_${ulid()}`;
}

export function generateEventId(): string {
  return `ev_${ulid()}`;
}

export function generateTraceId(): string {
  return `tr_${ulid()}`;
}
