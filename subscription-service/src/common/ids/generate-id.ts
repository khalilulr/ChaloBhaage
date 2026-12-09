import { ulid } from 'ulid';

export function generateSubscriptionId(): string {
  return `sub_${ulid()}`;
}

export function generateReceiptId(): string {
  return `rcp_${ulid()}`;
}

export function generateEventId(): string {
  return `ev_${ulid()}`;
}
