import { Injectable } from '@nestjs/common';
import {
  ActivityAssessmentService,
  ActivitySubmittedEnvelope,
  NonRetryableEventError,
} from '../assessments/activity-assessment.service';
import { ContractValidatorService } from './contract-validator.service';

export const CONSUMED_EVENT_TYPES = ['activity.submitted'] as const;

export type ConsumedEventType = (typeof CONSUMED_EVENT_TYPES)[number];

@Injectable()
export class VerificationEventsHandler {
  constructor(
    private readonly contracts: ContractValidatorService,
    private readonly activityAssessmentService: ActivityAssessmentService,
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
    }
  }
}
