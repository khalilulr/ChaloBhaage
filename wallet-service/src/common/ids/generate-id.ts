import { ulid } from 'ulid';

export function generateLedgerId(): string {
  return `l_${ulid()}`;
}

export function generateHoldId(): string {
  return `h_${ulid()}`;
}

export function generatePurchaseId(): string {
  return `pu_${ulid()}`;
}

export function generateEventId(): string {
  return `ev_${ulid()}`;
}

export function generateReconciliationId(): string {
  return `rc_${ulid()}`;
}
