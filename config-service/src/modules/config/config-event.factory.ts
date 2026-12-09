import { Prisma } from '@prisma/client';
import { generateEventId, generateTraceId } from '../../common/ids/generate-id';

export function buildConfigPublishedEnvelope(
  version: number,
  effectiveAt: Date,
  occurredAt: Date,
  traceId?: string,
): { eventId: string; envelope: Prisma.InputJsonValue } {
  const eventId = generateEventId();
  return {
    eventId,
    envelope: {
      event_id: eventId,
      type: 'config.published',
      version: 1,
      occurred_at: occurredAt.toISOString(),
      producer: 'config-service',
      trace_id: traceId ?? generateTraceId(),
      payload: {
        version,
        effective_at: effectiveAt.toISOString(),
      },
    },
  };
}
