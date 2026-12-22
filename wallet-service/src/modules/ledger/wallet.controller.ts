import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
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
    summary:
      'Get authenticated subject wallet balance, available, held explanation, and recent ledger',
  })
  @ApiResponse({
    status: 200,
    description: 'Wallet summary with available balance, held amount, explanation, and currency.',
    schema: {
      example: {
        data: {
          balance: 250,
          available: 250,
          held: 40,
          held_explanation:
            'Coins from flagged runs stay on hold until verification or appeal review completes.',
          currency: 'coins',
          recent: [
            {
              id: 'l_01J...',
              delta: 40,
              reason: 'run_verified',
              ref_id: 'act_01J...',
              at: '2026-12-18T10:00:00.000Z',
              type: 'run_reward',
              status: 'held',
              title: 'Run reward',
              badge_label: 'Held',
              ref: { type: 'activity', id: 'act_01J...' },
            },
          ],
        },
        error: null,
      },
    },
  })
  async getWallet(@CurrentSubject() subject: RequestSubject) {
    return this.walletQuery.getWalletSummary(subject.sub);
  }

  @Get('ledger')
  @ApiOperation({ summary: 'Paginate authenticated subject ledger with signed keyset cursor' })
  @ApiResponse({
    status: 200,
    description: 'Paginated ledger items with display type, status, title, badge_label, and ref.',
    schema: {
      example: {
        data: {
          items: [
            {
              id: 'l_01J...',
              delta: 40,
              reason: 'run_verified',
              ref_id: 'act_01J...',
              at: '2026-12-18T10:00:00.000Z',
              type: 'run_reward',
              status: 'released',
              title: 'Run reward',
              badge_label: 'Released',
              ref: { type: 'activity', id: 'act_01J...' },
            },
          ],
          next_cursor: null,
        },
        error: null,
      },
    },
  })
  async getLedger(@CurrentSubject() subject: RequestSubject, @Query() query: LedgerQueryDto) {
    return this.walletQuery.getLedgerPage(subject.sub, query.limit ?? 20, query.cursor);
  }
}
