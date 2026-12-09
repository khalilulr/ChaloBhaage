import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AdminRoles } from '../../common/decorators/admin-roles.decorator';
import { CurrentAdmin } from '../../common/decorators/current-subject.decorator';
import { AdminContext, AdminGuard } from '../../common/guards/admin.guard';
import { DecideReviewDto, ListReviewsQueryDto } from './reviews.dto';
import { ReviewsService } from './reviews.service';

@ApiTags('admin-reviews')
@ApiSecurity('internal-token')
@ApiHeader({ name: 'X-Admin-Id', required: true })
@ApiHeader({ name: 'X-Admin-Role', required: true, enum: ['reviewer', 'support', 'super_admin'] })
@UseGuards(AdminGuard)
@Controller('admin/reviews')
export class AdminReviewsController {
  constructor(private readonly reviewsService: ReviewsService) {}

  @Get()
  @AdminRoles('reviewer', 'support')
  @ApiOperation({ summary: 'List human review queue (oldest first)' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'ADMIN_ROLE_REQUIRED' })
  async listReviews(@Query() query: ListReviewsQueryDto) {
    return this.reviewsService.listReviews(query);
  }

  @Get(':assessment_id')
  @AdminRoles('reviewer', 'support')
  @ApiOperation({
    summary: 'Get review assessment detail (signals, analysis, history, no coordinates)',
  })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'ADMIN_ROLE_REQUIRED' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND' })
  async getReviewDetail(@Param('assessment_id') assessmentId: string) {
    return this.reviewsService.getReviewDetail(assessmentId);
  }

  @Post(':assessment_id/decision')
  @AdminRoles('reviewer')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Submit a reviewer decision (cleared, confirmed_suspicious, need_info; note required)',
  })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'ADMIN_ROLE_REQUIRED' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND' })
  @ApiResponse({ status: 409, description: 'ALREADY_DECIDED' })
  @ApiResponse({ status: 422, description: 'NOTE_REQUIRED or VALIDATION_FAILED' })
  async decideReview(
    @Param('assessment_id') assessmentId: string,
    @CurrentAdmin() admin: AdminContext,
    @Body() dto: DecideReviewDto,
  ) {
    const res = await this.reviewsService.decide({
      assessmentId,
      reviewerId: admin.id,
      outcome: dto.outcome,
      note: dto.note ?? '',
    });
    return {
      review_id: res.review.id,
      assessment_id: res.assessment.id,
      outcome: res.review.outcome,
      review_state: res.assessment.reviewState,
      final_outcome: res.assessment.finalOutcome,
      appeal_id: res.appeal?.id ?? null,
      published_event_type: res.publishedEventType,
    };
  }
}
