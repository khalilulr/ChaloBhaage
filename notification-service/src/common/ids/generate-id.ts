import { ulid } from 'ulid';

export function generateDeviceTokenId(): string {
  return `dt_${ulid()}`;
}

export function generateNotificationId(): string {
  return `ntf_${ulid()}`;
}

export function generateEventId(): string {
  return `ev_${ulid()}`;
}
