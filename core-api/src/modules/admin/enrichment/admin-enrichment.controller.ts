import { Doc } from '@/common/doc/doc.decorator';
import type { EnrichmentTarget } from '@/common/enums/enum';
import {
  EnrichmentCatalogDto,
  SetEnrichmentCredentialDto,
  TestEnrichmentProviderDto,
  TestEnrichmentProviderResponseDto,
  UpdateEnrichmentTargetDto,
} from '@/modules/enrichment/dto/enrichment.dto';
import { EnrichmentService } from '@/modules/enrichment/enrichment.service';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Admin } from '../admin.decorator';

/**
 * Enrichment settings: per kind of value (target) which providers run, in
 * which order, and their API keys. The page is built from `GET` alone, so a
 * new target or provider needs no console change beyond its translations.
 */
@ApiTags('Admin')
@Controller('admin/enrichment')
@Admin()
export class AdminEnrichmentController {
  constructor(private readonly enrichmentService: EnrichmentService) {}

  @Get()
  @Doc<EnrichmentCatalogDto>({
    summary: 'List enrichment targets and providers',
    description:
      'Every kind of value enrichment knows (CVE ids, ...) with its providers in priority order, their state and whether a credential is saved.',
    response: { serialization: EnrichmentCatalogDto },
  })
  getCatalog(): Promise<EnrichmentCatalogDto> {
    return this.enrichmentService.catalog();
  }

  @Patch(':target')
  @Doc<EnrichmentCatalogDto>({
    summary: 'Update an enrichment target',
    description:
      'Turns the target on or off, sets its cache time and orders or toggles its providers. Fields left out keep their value.',
    response: { serialization: EnrichmentCatalogDto },
  })
  updateTarget(
    @Param('target') target: string,
    @Body() dto: UpdateEnrichmentTargetDto,
  ): Promise<EnrichmentCatalogDto> {
    return this.enrichmentService.updateTarget(target as EnrichmentTarget, dto);
  }

  @Put('credentials/:provider')
  @Doc<EnrichmentCatalogDto>({
    summary: 'Set or remove an enrichment provider credential',
    description:
      'Saves the API key or token encrypted; null removes it. The value is never returned.',
    response: { serialization: EnrichmentCatalogDto },
  })
  setCredential(
    @Param('provider') provider: string,
    @Body() dto: SetEnrichmentCredentialDto,
  ): Promise<EnrichmentCatalogDto> {
    return this.enrichmentService.setCredential(provider, dto.value || null);
  }

  @Post(':target/providers/:provider/test')
  @HttpCode(HttpStatus.OK)
  @Doc<TestEnrichmentProviderResponseDto>({
    summary: 'Test an enrichment provider',
    description:
      "Looks one value (the target's sample when left out) up at one provider with the saved credential, without the cache. Works while the provider is off. A failing provider answers 200 with status \"error\" and the reason.",
    response: { serialization: TestEnrichmentProviderResponseDto },
  })
  testProvider(
    @Param('target') target: string,
    @Param('provider') provider: string,
    @Body() dto: TestEnrichmentProviderDto,
  ): Promise<TestEnrichmentProviderResponseDto> {
    return this.enrichmentService.testProvider(
      target as EnrichmentTarget,
      provider,
      dto.value,
    );
  }
}
