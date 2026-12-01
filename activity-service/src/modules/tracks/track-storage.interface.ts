import { Readable } from 'stream';

export const TRACK_STORAGE = Symbol('TRACK_STORAGE');

export class StorageUnavailableError extends Error {
  constructor(
    message = 'Object storage is temporarily unavailable',
    public readonly causeError?: unknown,
  ) {
    super(message);
    this.name = 'StorageUnavailableError';
  }
}

export interface StoredObjectSummary {
  key: string;
  lastModified: Date;
  size: number;
}

export interface TrackStorage {
  put(key: string, gzipBuffer: Buffer): Promise<void>;

  getStream(key: string): Promise<Readable>;

  delete(key: string): Promise<void>;

  exists(key: string): Promise<boolean>;

  signedGetUrl(key: string, ttlSeconds: number): Promise<string>;

  listOlderThan(prefix: string, cutoff: Date, limit: number): Promise<StoredObjectSummary[]>;
}

/**
 * Builds canonical object storage key: `tracks/{yyyy}/{mm}/{activity_id}.json.gz`.
 */
export function buildTrackKey(activityId: string, startedAt: Date): string {
  const year = startedAt.getUTCFullYear();
  const month = String(startedAt.getUTCMonth() + 1).padStart(2, '0');
  return `tracks/${year}/${month}/${activityId}.json.gz`;
}
