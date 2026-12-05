import { Module } from '@nestjs/common';
import { AppConfigModule } from '../../common/config/app-config.module';
import { TRACK_STORAGE } from './track-storage.interface';
import { S3TrackStorage } from './s3-track.storage';

@Module({
  imports: [AppConfigModule],
  providers: [{ provide: TRACK_STORAGE, useClass: S3TrackStorage }, S3TrackStorage],
  exports: [TRACK_STORAGE, S3TrackStorage],
})
export class TracksModule {}
