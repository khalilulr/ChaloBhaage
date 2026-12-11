import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { InternalTokenGuard } from '../../common/guards/internal-token.guard';
import { SubscriptionQueryService } from './subscription-query.service';

@ApiTags('internal')
@ApiSecurity('internal-token')
@UseGuards(InternalTokenGuard)
@Controller('internal')
export class InternalSubscriptionController {
  constructor(private readonly queryService: SubscriptionQueryService) {}

  @Get('users/:id/premium')
  @ApiOperation({ summary: 'Read premium status for a user (internal)' })
  async getUserPremium(@Param('id') userId: string) {
    return this.queryService.getInternalUserPremium(userId);
  }
}
