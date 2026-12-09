import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentSubject, RequestSubject } from '../../common/decorators/current-subject.decorator';
import { AppException } from '../../common/errors/app.exception';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RestoreSubscriptionsDto, VerifySubscriptionDto } from './dto/subscription.dto';
import { SubscriptionPersistenceService } from './subscription-persistence.service';
import { SubscriptionQueryService } from './subscription-query.service';

@ApiTags('subscription')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('subscription')
export class SubscriptionController {
  constructor(
    private readonly queryService: SubscriptionQueryService,
    private readonly persistenceService: SubscriptionPersistenceService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Get authenticated user subscription and premium status' })
  async getSubscription(@CurrentSubject() subject: RequestSubject) {
    if (subject.sub_type === 'guest') {
      throw AppException.accountRequired('Guests cannot subscribe.');
    }
    return this.queryService.getUserSubscription(subject.sub);
  }

  @Post('verify')
  @HttpCode(HttpStatus.OK)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ summary: 'Verify a store purchase token and recompute premium status' })
  async verify(
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: VerifySubscriptionDto,
    @Headers('idempotency-key') idempotencyKey?: string,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.persistenceService.verifyPurchase({
      userId: subject.sub,
      subType: subject.sub_type,
      store: dto.store,
      productId: dto.product_id,
      purchaseToken: dto.purchase_token,
      idempotencyKey,
      traceId,
    });
  }

  @Post('restore')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Re-verify and rebind only the caller own store purchases' })
  async restore(
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: RestoreSubscriptionsDto,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.persistenceService.restorePurchases({
      userId: subject.sub,
      subType: subject.sub_type,
      purchases: dto?.purchases,
      traceId,
    });
  }
}
