import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentSubject, RequestSubject } from '../../common/decorators/current-subject.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { LedgerQueryDto } from './dto/wallet.dto';
import { WalletQueryService } from './wallet-query.service';

@ApiTags('wallet')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('wallet')
export class WalletController {
  constructor(private readonly walletQuery: WalletQueryService) {}

  @Get()
  @ApiOperation({
    summary: 'Get authenticated subject wallet balance, held sum, and recent ledger',
  })
  async getWallet(@CurrentSubject() subject: RequestSubject) {
    return this.walletQuery.getWalletSummary(subject.sub);
  }

  @Get('ledger')
  @ApiOperation({ summary: 'Paginate authenticated subject ledger with signed keyset cursor' })
  async getLedger(@CurrentSubject() subject: RequestSubject, @Query() query: LedgerQueryDto) {
    return this.walletQuery.getLedgerPage(subject.sub, query.limit ?? 20, query.cursor);
  }
}
