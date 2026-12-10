import { Module } from '@nestjs/common';
import { CARD_STORAGE } from './card-storage.interface';
import { S3CardStorage } from './s3-card.storage';

@Module({
  providers: [
    S3CardStorage,
    {
      provide: CARD_STORAGE,
      useExisting: S3CardStorage,
    },
  ],
  exports: [CARD_STORAGE, S3CardStorage],
})
export class StorageModule {}
