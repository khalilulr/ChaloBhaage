import { ulid } from 'ulid';

export function generateId(prefix: string): string {
  return `${prefix}${ulid()}`;
}

export const generateAssessmentId = (): string => generateId('as_');
export const generateReviewId = (): string => generateId('rv_');
export const generateAppealId = (): string => generateId('ap_');
export const generateEventId = (): string => generateId('ev_');
export const generateBlockEventId = (): string => generateId('lb_');
