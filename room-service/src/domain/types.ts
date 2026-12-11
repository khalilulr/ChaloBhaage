export type RoomMode = 'timed' | 'distance';
export type RoomStatus = 'lobby' | 'countdown' | 'live' | 'finished' | 'cancelled';
export type LiveMode = 'live' | 'results_only';
export type SubjectType = 'guest' | 'user';

export interface LobbyMemberRef {
  id: string;
  subjectId: string;
  subjectType: SubjectType;
  joinedAt: Date;
  leftAt: Date | null;
  removed: boolean;
}
