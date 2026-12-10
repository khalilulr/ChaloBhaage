import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { InternalTokenGuard } from '../../common/guards/internal-token.guard';
import { ProgressionService } from './progression.service';

@ApiTags('internal')
@ApiSecurity('internal-token')
@UseGuards(InternalTokenGuard)
@Controller('internal')
export class InternalProgressionController {
  constructor(private readonly progressionService: ProgressionService) {}

  @Get('users/:id/progress')
  @ApiOperation({ summary: 'Internal lookup of user progression summary' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  async getUserProgress(@Param('id') userId: string) {
    return this.progressionService.getInternalProgress(userId);
  }
}
