import { ToolCategory } from '@/common/enums/enum';
import { ScreenshotPayload } from '@/common/interfaces/app.interface';
import type { JobDataResultType } from '@/common/types/app.types';
import type { Asset } from '@/modules/assets/entities/assets.entity';
import type { HttpResponse } from '@/modules/assets/entities/http-response.entity';
import type { Logger } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

export interface ConnectorResultContext {
  jobId: string;
  logger: Logger;
}

/**
 * How a connector job's result is read from `raw` when it arrives with an
 * empty typed payload.
 */
export interface ConnectorResultParser {
  /**
   * @returns undefined for an empty result.
   * @throws when `raw` does not have the category's shape.
   */
  parse(raw: string, ctx: ConnectorResultContext): JobDataResultType | undefined;
  /** preinstalled connector that sends nothing = lost result */
  requiresRaw: boolean;
}

/**
 * The worker's connector gateway refuses messages over 16 MiB
 * (worker `maxSingleDataBytes`), so a larger screenshot cannot be whole.
 */
export const CONNECTOR_SCREENSHOT_MAX_RAW_BYTES = 16 << 20;

/**
 * The subdomains and http_probe connectors report their items once per job as
 * a JSON array: subdomains → the array, http_probe → its first answered item,
 * else its first item (one probe per job; extras are dropped with a warning).
 */
function parseItemArray(
  category: ToolCategory.SUBDOMAINS | ToolCategory.HTTP_PROBE,
): ConnectorResultParser['parse'] {
  return (raw, { jobId, logger }) => {
    const all: unknown = JSON.parse(raw);
    if (!Array.isArray(all)) {
      throw new Error(`Connector result for job ${jobId} is not a JSON array`);
    }
    const parsed = all.filter(
      (item): item is object =>
        typeof item === 'object' && item !== null && !Array.isArray(item),
    );
    if (parsed.length < all.length) {
      logger.warn(
        `Connector result for job ${jobId}: ignored ${all.length - parsed.length} non-object items`,
      );
    }
    if (parsed.length === 0) return undefined;
    if (category === ToolCategory.SUBDOMAINS) return parsed as Asset[];
    // httpx reports a probe that got no response as `failed: true` without a
    // status_code; that must not hide a later scheme that answered.
    const answered = parsed.find((item) => {
      const probe = item as { failed?: unknown; status_code?: unknown };
      return probe.failed !== true && typeof probe.status_code === 'number';
    });
    if (parsed.length > 1) {
      logger.warn(
        `http_probe job ${jobId} returned ${parsed.length} items; using the first ${answered ? 'successful one' : 'one'}`,
      );
    }
    return (answered ?? parsed[0]) as HttpResponse;
  };
}

/**
 * A screenshot connector sends one `{ screenshot: <base64>, url }` object, the
 * shape the built-in tool produces, validated with the same class the data
 * adapter checks it against.
 */
function parseScreenshot(
  raw: string,
  { jobId }: ConnectorResultContext,
): ScreenshotPayload | undefined {
  // Checked before JSON.parse, so an oversized raw is refused without
  // building its parsed copy.
  if (Buffer.byteLength(raw) > CONNECTOR_SCREENSHOT_MAX_RAW_BYTES) {
    throw new Error(
      `Connector screenshot result for job ${jobId} exceeds ${CONNECTOR_SCREENSHOT_MAX_RAW_BYTES >> 20} MiB`,
    );
  }
  const value: unknown = JSON.parse(raw);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(
      `Connector screenshot result for job ${jobId} is not a JSON object`,
    );
  }
  const payload = plainToInstance(ScreenshotPayload, value);
  const errors = validateSync(payload);
  if (errors.length > 0) {
    throw new Error(
      `Connector screenshot result for job ${jobId} is invalid: ${errors.map((e) => e.property).join(', ')}`,
    );
  }
  // An empty screenshot is a page that did not render: no result.
  if (!payload.screenshot) return undefined;
  // The data adapter stores nothing without a url, so the job would pass as
  // synced with nothing stored.
  if (!payload.url) {
    throw new Error(`Connector screenshot result for job ${jobId} has no url`);
  }
  return { screenshot: payload.screenshot, url: payload.url };
}

/**
 * Categories whose connector results are read from `raw`. A connector job in
 * any other category is synced from its typed payload.
 */
export const CONNECTOR_RESULT_PARSERS: Partial<
  Record<ToolCategory, ConnectorResultParser>
> = {
  // A current worker always sends at least `[]`.
  [ToolCategory.SUBDOMAINS]: {
    parse: parseItemArray(ToolCategory.SUBDOMAINS),
    requiresRaw: true,
  },
  [ToolCategory.HTTP_PROBE]: {
    parse: parseItemArray(ToolCategory.HTTP_PROBE),
    requiresRaw: true,
  },
  // The worker sends "" when the connector produced no screenshot.
  [ToolCategory.SCREENSHOT]: { parse: parseScreenshot, requiresRaw: false },
};
