import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AppException } from '../../common/errors/app.exception';
import { InternalTokenGuard } from '../../common/guards/internal-token.guard';
import { AssessmentRepository } from '../assessments/assessment.repository';
import { CountersService } from './counters.service';

@ApiTags('internal-verification')
@ApiSecurity('internal-token')
@UseGuards(InternalTokenGuard)
@Controller('internal')
export class InternalVerificationController {
  constructor(
    private readonly countersService: CountersService,
    private readonly assessmentRepo: AssessmentRepository,
  ) {}

  @Get('users/:id/level-access')
  @ApiOperation({ summary: 'Internal lookup of user level access and block status' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  async getUserLevelAccess(@Param('id') userId: string) {
    const access = await this.countersService.getLevelAccess(userId);
    return {
      user_id: userId,
      ...access,
    };
  }

  @Get('activities/:id/verdict')
  @ApiOperation({ summary: 'Internal lookup of an activity verification verdict' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND' })
  async getActivityVerdict(@Param('id') activityId: string) {
    const assessment = await this.assessmentRepo.findByActivityId(activityId);
    if (!assessment) {
      throw AppException.notFound('Assessment');
    }
    return {
      activity_id: assessment.activityId,
      assessment_id: assessment.id,
      owner_id: assessment.ownerId,
      owner_type: assessment.ownerType,
      verdict: assessment.verdict,
      risk_score: Number(assessment.riskScore),
      risk_level: assessment.riskLevel,
      review_state: assessment.reviewState,
      final_outcome: assessment.finalOutcome,
      decided_at: assessment.decidedAt ? assessment.decidedAt.toISOString() : null,
      config_version: assessment.configVersion,
      model_version: assessment.modelVersion,
    };
  }
}
