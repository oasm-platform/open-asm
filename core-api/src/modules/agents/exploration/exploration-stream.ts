import { Logger } from '@nestjs/common';
import type { RedisService } from '@/services/redis/redis.service';

const logger = new Logger('ExplorationStream');

/**
 * Redis channel carrying the exploration parts of one conversation to the chat
 * streams open on any API instance (the same way the HTTP request log reaches
 * them). The chat stream forwards each message as a transient `data-*` part.
 */
export const explorationChannel = (conversationId: string): string =>
  `agents:exploration:chan:${conversationId}`;

export type ExplorationStreamPartType =
  | 'data-operator-question'
  | 'data-operator-question-resolved'
  | 'data-exploration-updated';

export interface ExplorationStreamPart {
  type: ExplorationStreamPartType;
  data: Record<string, unknown>;
}

const PART_TYPES: ReadonlySet<string> = new Set<ExplorationStreamPartType>([
  'data-operator-question',
  'data-operator-question-resolved',
  'data-exploration-updated',
]);

/** A message off the channel is data from Redis: only a known part with an object payload passes */
export function parseStreamPart(raw: string): ExplorationStreamPart | null {
  try {
    const value = JSON.parse(raw) as Partial<ExplorationStreamPart>;
    if (
      typeof value.type === 'string' &&
      PART_TYPES.has(value.type) &&
      typeof value.data === 'object' &&
      value.data !== null
    ) {
      return value as ExplorationStreamPart;
    }
  } catch {
    // not ours
  }
  return null;
}

/** Best effort: a part nobody receives is not worth failing the write that raised it */
export async function publishStreamPart(
  redis: Pick<RedisService, 'publish'>,
  conversationId: string,
  part: ExplorationStreamPart,
): Promise<void> {
  try {
    await redis.publish(explorationChannel(conversationId), JSON.stringify(part));
  } catch (error) {
    logger.warn(`Could not publish ${part.type} of ${conversationId}: ${String(error)}`);
  }
}
