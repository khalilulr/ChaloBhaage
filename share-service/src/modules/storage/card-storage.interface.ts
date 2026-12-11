import { Readable } from 'stream';

export const CARD_STORAGE = Symbol('CARD_STORAGE');

export class StorageUnavailableError extends Error {
  constructor(
    message = 'Card object storage is temporarily unavailable',
    public readonly causeError?: unknown,
  ) {
    super(message);
    this.name = 'StorageUnavailableError';
  }
}

export class StorageObjectNotFoundError extends Error {
  constructor(key: string) {
    super(`Card image object not found: ${key}`);
    this.name = 'StorageObjectNotFoundError';
  }
}

export interface CardStorage {
  put(key: string, pngBuffer: Buffer): Promise<void>;
  getStream(key: string): Promise<Readable>;
  delete(key: string): Promise<void>;
}

/**
 * Builds canonical private object storage key: `cards/{yyyy}/{mm}/{share_id}.png`.
 */
export function buildCardImageKey(shareId: string, createdAt = new Date()): string {
  const year = createdAt.getUTCFullYear();
  const month = String(createdAt.getUTCMonth() + 1).padStart(2, '0');
  return `cards/${year}/${month}/${shareId}.png`;
}
