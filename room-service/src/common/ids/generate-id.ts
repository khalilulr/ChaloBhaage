import { ulid } from 'ulid';

export function generateRoomId(): string {
  return `rm_${ulid()}`;
}

export function generateMemberId(): string {
  return `mb_${ulid()}`;
}

export function generateEventId(): string {
  return `ev_${ulid()}`;
}

export function generateGuestDeviceId(): string {
  return `room-guest-${ulid()}`;
}
