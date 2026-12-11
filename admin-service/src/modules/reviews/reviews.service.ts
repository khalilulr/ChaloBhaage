import { Injectable } from '@nestjs/common';
import { AuthenticatedAdmin } from '../../common/types/admin.types';
import { DownstreamClient } from '../../downstream/downstream.client';
import { DecisionDto, ListAppealsQueryDto, ListReviewsQueryDto } from './dto/reviews.dto';

@Injectable()
export class ReviewsService {
  constructor(private readonly downstream: DownstreamClient) {}

  async listReviews(admin: AuthenticatedAdmin, query: ListReviewsQueryDto, traceId?: string) {
    return this.downstream.request({
      service: 'verification',
      method: 'GET',
      path: '/internal/reviews',
      admin,
      query: {
        status: query.status,
        risk_level: query.risk_level,
        limit: query.limit,
        cursor: query.cursor,
      },
      traceId,
    });
  }

  async getReview(admin: AuthenticatedAdmin, assessmentId: string, traceId?: string) {
    return this.downstream.request({
      service: 'verification',
      method: 'GET',
      path: `/internal/reviews/${encodeURIComponent(assessmentId)}`,
      admin,
      traceId,
    });
  }

  async decideReview(
    admin: AuthenticatedAdmin,
    assessmentId: string,
    dto: DecisionDto,
    traceId?: string,
  ) {
    return this.downstream.request({
      service: 'verification',
      method: 'POST',
      path: `/internal/reviews/${encodeURIComponent(assessmentId)}/decision`,
      admin,
      body: { outcome: dto.outcome, note: dto.note },
      traceId,
    });
  }

  async listAppeals(admin: AuthenticatedAdmin, query: ListAppealsQueryDto, traceId?: string) {
    return this.downstream.request({
      service: 'verification',
      method: 'GET',
      path: '/internal/appeals',
      admin,
      query: {
        status: query.status,
        limit: query.limit,
        cursor: query.cursor,
      },
      traceId,
    });
  }

  async decideAppeal(admin: AuthenticatedAdmin, id: string, dto: DecisionDto, traceId?: string) {
    return this.downstream.request({
      service: 'verification',
      method: 'POST',
      path: `/internal/appeals/${encodeURIComponent(id)}/decision`,
      admin,
      body: { outcome: dto.outcome, note: dto.note },
      traceId,
    });
  }
}
