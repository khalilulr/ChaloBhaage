import { Module } from '@nestjs/common';
import { AppConfigModule } from '../../common/config/app-config.module';
import { RepositoriesModule } from '../../repositories/repositories.module';
import { TracksModule } from '../tracks/tracks.module';
import { ActivityPersistenceService } from './activity-persistence.service';

@Module({
  imports: [AppConfigModule, RepositoriesModule, TracksModule],
  providers: [ActivityPersistenceService],
  exports: [ActivityPersistenceService],
})
export class ActivitiesModule {}
