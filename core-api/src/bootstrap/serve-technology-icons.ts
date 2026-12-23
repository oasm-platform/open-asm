import {
  CACHE_STATIC_RESOURCE,
  TECHNOLOGY_ICONS_PATH,
} from '@/common/constants/app.constants';
import type { NestNodeApplication, NodeResponse } from '@nestjs/platform-node';

/**
 * Serves the technology icons of the bundled catalogue. They come from a
 * community repository and share the console's origin, so an SVG opened
 * directly must not be able to run script.
 */
export function serveTechnologyIcons(
  app: NestNodeApplication,
  directory: string,
): void {
  app.useStaticAssets(directory, {
    prefix: TECHNOLOGY_ICONS_PATH,
    setHeaders: (res: NodeResponse) => {
      res.set('Cache-Control', `max-age=${CACHE_STATIC_RESOURCE}, no-transform`);
      res.set('X-Content-Type-Options', 'nosniff');
      res.set(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
      );
    },
  });
}
