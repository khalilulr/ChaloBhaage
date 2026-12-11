import { Injectable } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { AuthenticatedAdmin } from '../../common/types/admin.types';
import { decodeTrackBuffer, simplifyRouteToTuples } from '../../domain/route/simplify-route';
import { DownstreamClient } from '../../downstream/downstream.client';
import { DecisionDto, ListAppealsQueryDto, ListReviewsQueryDto } from './dto/reviews.dto';

@Injectable()
export class ReviewsService {
  constructor(
    private readonly downstream: DownstreamClient,
    private readonly config: AppConfig,
  ) {}

  async listReviews(admin: AuthenticatedAdmin, query: ListReviewsQueryDto, traceId?: string) {
    return this.downstream.request({
      service: 'verification',
      method: 'GET',
      path: '/admin/reviews',
      admin,
      query: {
        status: query.status,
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
      path: `/admin/reviews/${encodeURIComponent(assessmentId)}`,
      admin,
      traceId,
    });
  }

  async getReviewRoute(
    admin: AuthenticatedAdmin,
    assessmentId: string,
    traceId?: string,
  ): Promise<{ points: Array<[number, number]> }> {
    const detail = await this.downstream.request<{ activity_id?: string }>({
      service: 'verification',
      method: 'GET',
      path: `/admin/reviews/${encodeURIComponent(assessmentId)}`,
      admin,
      traceId,
    });

    const activityId =
      detail && typeof detail.activity_id === 'string' ? detail.activity_id.trim() : '';
    if (!activityId) {
      throw new AppException(
        ErrorCode.TRACK_NOT_AVAILABLE,
        'Track is not available for this assessment',
      );
    }

    let rawTrack: Buffer;
    try {
      rawTrack = await this.downstream.requestBuffer({
        service: 'activity',
        path: `/internal/activities/${encodeURIComponent(activityId)}/track`,
        admin,
        traceId,
        maxBytes: this.config.maxTrackDownloadBytes,
      });
    } catch (err: unknown) {
      if (err instanceof AppException && err.getStatus() === 404) {
        throw new AppException(
          ErrorCode.TRACK_NOT_AVAILABLE,
          'Track is not available for this activity',
        );
      }
      throw err;
    }

    const points = await decodeTrackBuffer(rawTrack, this.config.maxTrackUncompressedBytes);
    if (points.length === 0) {
      throw new AppException(
        ErrorCode.TRACK_NOT_AVAILABLE,
        'Track contains no valid GPS coordinates',
      );
    }

    return {
      points: simplifyRouteToTuples(points, 500),
    };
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
      path: `/admin/reviews/${encodeURIComponent(assessmentId)}/decision`,
      admin,
      body: { outcome: dto.outcome, note: dto.note },
      traceId,
    });
  }

  async listAppeals(admin: AuthenticatedAdmin, query: ListAppealsQueryDto, traceId?: string) {
    return this.downstream.request({
      service: 'verification',
      method: 'GET',
      path: '/admin/appeals',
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
      path: `/admin/appeals/${encodeURIComponent(id)}/decision`,
      admin,
      body: { outcome: dto.outcome, note: dto.note },
      traceId,
    });
  }
}
