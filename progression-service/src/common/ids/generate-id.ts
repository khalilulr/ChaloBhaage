import { ulid } from 'ulid';

export function generateSkipId(): string {
  return `sk_${ulid()}`;
}

export function generateRatingEventId(): string {
  return `re_${ulid()}`;
}

export function generateEventId(): string {
  return `ev_${ulid()}`;
}

export function generateStreakFreezeUseId(): string {
  return `sfu_${ulid()}`;
}
