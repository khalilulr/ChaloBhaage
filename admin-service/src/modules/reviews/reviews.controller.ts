import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuditRead } from '../../common/decorators/audit.decorator';
import { CurrentAdmin } from '../../common/decorators/current-admin.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AdminJwtAuthGuard } from '../../common/guards/admin-jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { AuthenticatedAdmin } from '../../common/types/admin.types';
import { DecisionDto, ListAppealsQueryDto, ListReviewsQueryDto } from './dto/reviews.dto';
import { ReviewsService } from './reviews.service';

@ApiTags('Reviews & Appeals')
@ApiBearerAuth()
@Controller()
@UseGuards(AdminJwtAuthGuard, RolesGuard)
export class ReviewsController {
  constructor(private readonly reviewsService: ReviewsService) {}

  @Get('reviews')
  @RequirePermission('reviews:read')
  @ApiOperation({ summary: 'List flagged activity reviews from verification-service' })
  async listReviews(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Query() query: ListReviewsQueryDto,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.reviewsService.listReviews(admin, query, traceId);
  }

  @Get('reviews/:assessment_id')
  @RequirePermission('reviews:read')
  @ApiOperation({ summary: 'Get review detail by assessment_id from verification-service' })
  async getReview(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Param('assessment_id') assessmentId: string,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.reviewsService.getReview(admin, assessmentId, traceId);
  }

  @Get('reviews/:assessment_id/route')
  @RequirePermission('reviews:route:read')
  @AuditRead('assessment_id')
  @ApiOperation({
    summary:
      'Fetch raw track from activity-service for a review assessment and return <= 500 simplified points',
  })
  async getReviewRoute(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Param('assessment_id') assessmentId: string,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.reviewsService.getReviewRoute(admin, assessmentId, traceId);
  }

  @Post('reviews/:assessment_id/decision')
  @RequirePermission('reviews:decide')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Submit review decision to verification-service' })
  async decideReview(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Param('assessment_id') assessmentId: string,
    @Body() dto: DecisionDto,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.reviewsService.decideReview(admin, assessmentId, dto, traceId);
  }

  @Get('appeals')
  @RequirePermission('appeals:read')
  @ApiOperation({ summary: 'List user appeals from verification-service' })
  async listAppeals(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Query() query: ListAppealsQueryDto,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.reviewsService.listAppeals(admin, query, traceId);
  }

  @Post('appeals/:id/decision')
  @RequirePermission('appeals:decide')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Submit appeal decision to verification-service' })
  async decideAppeal(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Param('id') id: string,
    @Body() dto: DecisionDto,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.reviewsService.decideAppeal(admin, id, dto, traceId);
  }
}
