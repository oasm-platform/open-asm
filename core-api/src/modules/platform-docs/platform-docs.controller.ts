import {
  Controller,
  Get,
  Header,
  NotFoundException,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { OpenAPIObject } from '@nestjs/swagger';
import { Public } from '@/common/decorators/app.decorator';
import { PlatformDocsService } from './platform-docs.service';

/**
 * The API reference for workspace API keys, open to everyone (it describes
 * the API, it exposes no data) and served in every environment. Never marked
 * `@ApiKeyAccess()`, and hidden from both documents. `@Public()` is on each
 * handler because AuthGuard reads it from the handler only.
 */
@ApiExcludeController()
@Controller('platform')
export class PlatformDocsController {
  constructor(private readonly docs: PlatformDocsService) {}

  @Public()
  @Get('docs')
  @Header('Content-Type', 'text/html; charset=utf-8')
  reference(): string {
    const html = this.docs.getReferenceHtml();
    if (!html) throw new NotFoundException('Platform API docs are not available');
    return html;
  }

  @Public()
  @Get('openapi.json')
  document(): OpenAPIObject {
    const document = this.docs.getDocument();
    if (!document) throw new NotFoundException('Platform API docs are not available');
    return document;
  }
}
