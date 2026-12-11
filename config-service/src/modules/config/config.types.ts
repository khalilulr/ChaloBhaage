import { ConfigSection, ConfigSnapshot } from '../../domain/config-snapshot.types';

export interface ActorContext {
  id: string;
  role: string;
}

export interface PublishConfigInput {
  summary: string;
  effective_at?: Date | string | null;
}

export interface RollbackConfigInput {
  version: number;
  summary: string;
}

export interface DraftState {
  base_version: number | null;
  pending_sections: ConfigSection[];
  drafts: Partial<Record<ConfigSection, unknown>>;
  merged_snapshot: ConfigSnapshot;
}
