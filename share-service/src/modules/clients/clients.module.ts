import { Global, Module } from '@nestjs/common';
import { ActivityClient } from './activity.client';
import { RoomClient } from './room.client';
import { WalletClient } from './wallet.client';

@Global()
@Module({
  providers: [ActivityClient, RoomClient, WalletClient],
  exports: [ActivityClient, RoomClient, WalletClient],
})
export class ClientsModule {}
