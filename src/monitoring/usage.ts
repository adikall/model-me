import { createHmac } from 'node:crypto';
import type { PostHogSettings } from '../config/monitoring.ts';
import type { ErrorCode } from '../ops/errors.ts';
import { VERSION } from '../version.ts';
import { createOutbox } from './outbox.ts';
import type { DeliveryFailure } from './outbox.ts';

/**
 * Usage events to PostHog, off unless POSTHOG_KEY is set.
 *
 * These types are the whole list of what can be sent, and `encode` below adds only the
 * constants PostHog needs. The same list, in words, is in
 * docs/wiki/decisions/0012-monitoring.md.
 */
export type SizeBand = 'under_1_mb' | 'under_10_mb' | 'under_100_mb' | 'under_1_gb' | 'over_1_gb';
export type AgeBand = 'under_1_hour' | 'under_1_day' | 'under_7_days' | 'older';
type MediaType = 'image' | 'video' | 'audio';

type NoFields = Record<string, never>;
interface EventFields {
  owner_signed_in: NoFields;
  workspace_created: NoFields;
  agent_created: NoFields;
  agent_revoked: NoFields;
  operation_completed: {
    /** A registered name, or `unknown` for any other: never what the caller typed. */
    operation: string;
    transport: 'rest' | 'mcp';
    ok: boolean;
    error_code?: ErrorCode;
    duration_ms: number;
    /** Mutations that succeeded: whether this was a repeat of an earlier call. */
    replayed?: boolean;
    /** Searches and retrievals that succeeded: whether they found nothing. */
    empty?: boolean;
  };
  /** Once for each agent and minute, however many calls were refused. */
  limit_reached: { limit: 'agent' | 'workspace' };
  file_uploaded: { ok: boolean; error_code?: ErrorCode | 'interrupted'; media_type?: MediaType; size_band?: SizeBand };
  file_downloaded: { ok: boolean; media_type: MediaType; saved_by: 'same_agent' | 'another_agent'; saved_age: AgeBand };
}
export type UsageEvent = keyof EventFields;

/** Who an event is about. The ids never leave: see `opaque`. */
export interface Who {
  workspaceId?: string | undefined;
  agentId?: string;
}

export interface Usage {
  /** Never waits and never throws. */
  record<E extends UsageEvent>(event: E, who: Who, fields: EventFields[E]): void;
  close: (withinMs: number) => Promise<void>;
}

export const noUsage: Usage = { record: () => undefined, close: () => Promise.resolve() };

const MB = 1024 ** 2;
export function sizeBand(bytes: number): SizeBand {
  if (bytes < MB) return 'under_1_mb';
  if (bytes < 10 * MB) return 'under_10_mb';
  if (bytes < 100 * MB) return 'under_100_mb';
  return bytes < 1024 * MB ? 'under_1_gb' : 'over_1_gb';
}
export function ageBand(seconds: number): AgeBand {
  if (seconds < 3_600) return 'under_1_hour';
  if (seconds < 86_400) return 'under_1_day';
  return seconds < 7 * 86_400 ? 'under_7_days' : 'older';
}

interface Sent {
  event: string;
  distinct_id: string;
  timestamp: string;
  properties: Record<string, string | number | boolean>;
}

export function createUsage(settings: PostHogSettings, secret: string, onFailure: (failure: DeliveryFailure) => void): Usage {
  // A key of its own, so what is sent says nothing about the secret or anything else made with it.
  const key = createHmac('sha256', secret).update('model-me usage identifiers v1').digest();
  const opaque = (kind: 'workspace' | 'agent', id: string): string => createHmac('sha256', key).update(`${kind}:${id}`).digest('hex').slice(0, 32);
  const outbox = createOutbox<Sent>({
    url: settings.url,
    headers: { 'content-type': 'application/json', 'user-agent': `model-me-core/${VERSION}` },
    encode: (batch) => JSON.stringify({ api_key: settings.key, batch }),
    limit: 1_000,
    batch: 50,
    delayMs: 5_000,
    onFailure,
  });
  return {
    record: (event, who, fields) => {
      outbox.add({
        event,
        // Before the first workspace exists there is nothing to identify.
        distinct_id: who.workspaceId === undefined ? 'no_workspace' : opaque('workspace', who.workspaceId),
        timestamp: new Date().toISOString(),
        properties: {
          ...fields,
          ...(who.agentId === undefined ? {} : { agent: opaque('agent', who.agentId) }),
          // No person profile, no location lookup, and not the address of this server either.
          $process_person_profile: false,
          $geoip_disable: true,
          $ip: '0.0.0.0',
        },
      });
    },
    close: outbox.close,
  };
}
