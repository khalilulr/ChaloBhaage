import { Injectable } from '@nestjs/common';
import {
  ActivityAssessmentService,
  ActivitySubmittedEnvelope,
  NonRetryableEventError,
} from '../assessments/activity-assessment.service';
import { ContractValidatorService } from './contract-validator.service';
import {
  AccountMergedEnvelope,
  SubjectDeletedEnvelope,
  SubjectLifecycleService,
} from './subject-lifecycle.service';

export const CONSUMED_EVENT_TYPES = [
  'activity.submitted',
  'account.merged',
  'subject.deleted',
] as const;

export type ConsumedEventType = (typeof CONSUMED_EVENT_TYPES)[number];

@Injectable()
export class VerificationEventsHandler {
  constructor(
    private readonly contracts: ContractValidatorService,
    private readonly activityAssessmentService: ActivityAssessmentService,
    private readonly subjectLifecycleService?: SubjectLifecycleService,
  ) {}

  async handleRaw(
    expectedEventType: ConsumedEventType,
    rawJson: string,
    retryCount = 0,
  ): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new NonRetryableEventError('INVALID_JSON: Malformed JSON event message.');
    }
    await this.handleEnvelope(expectedEventType, parsed, retryCount);
  }

  async handleEnvelope(
    expectedEventType: ConsumedEventType,
    rawEnvelope: unknown,
    retryCount = 0,
  ): Promise<void> {
    const check = this.contracts.validate(expectedEventType, rawEnvelope);
    if (!check.valid) {
      throw new NonRetryableEventError(`SCHEMA_VALIDATION_FAILED: ${check.reason}`);
    }

    switch (expectedEventType) {
      case 'activity.submitted':
        await this.activityAssessmentService.processSubmitted(
          rawEnvelope as ActivitySubmittedEnvelope,
          retryCount,
        );
        return;
      case 'account.merged':
        if (!this.subjectLifecycleService) {
          throw new Error('SubjectLifecycleService not configured');
        }
        await this.subjectLifecycleService.handleAccountMerged(
          rawEnvelope as AccountMergedEnvelope,
        );
        return;
      case 'subject.deleted':
        if (!this.subjectLifecycleService) {
          throw new Error('SubjectLifecycleService not configured');
        }
        await this.subjectLifecycleService.handleSubjectDeleted(
          rawEnvelope as SubjectDeletedEnvelope,
        );
        return;
    }
  }
}
