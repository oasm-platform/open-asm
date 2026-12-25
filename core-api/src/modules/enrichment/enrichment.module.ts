import { Module } from '@nestjs/common';
import { SystemConfigsModule } from '../admin/system-configs/system-configs.module';
import { EnrichmentRegistry } from './enrichment.registry';
import { EnrichmentService } from './enrichment.service';
import { ENRICHMENT_PROVIDERS, ENRICHMENT_TARGETS } from './enrichment.types';
import { CveEnrichmentTarget } from './targets/cve/cve.target';
import { CirclProvider } from './targets/cve/providers/circl.provider';
import { CisaKevProvider } from './targets/cve/providers/cisa-kev.provider';
import { CveOrgProvider } from './targets/cve/providers/cve-org.provider';
import { FirstEpssProvider } from './targets/cve/providers/first-epss.provider';
import { GithubAdvisoryProvider } from './targets/cve/providers/github-advisory.provider';
import { NvdProvider } from './targets/cve/providers/nvd.provider';
import { OsvProvider } from './targets/cve/providers/osv.provider';

/**
 * Every enrichment target and its providers. To add one: a class
 * implementing `EnrichmentTargetDefinition` or `EnrichmentProvider`, listed
 * here. A target's providers in {@link PROVIDERS} order is their default
 * priority.
 */
const TARGETS = [CveEnrichmentTarget];
const PROVIDERS = [
  // CVE
  CveOrgProvider,
  CisaKevProvider,
  FirstEpssProvider,
  NvdProvider,
  GithubAdvisoryProvider,
  OsvProvider,
  CirclProvider,
];

/**
 * Enrichment: looks values (CVE ids today) up at the outside providers an
 * admin enabled for their kind and merges the answers. No routes of its own:
 * `GET /vulnerabilities/:id/cve-enrichment` and `/admin/enrichment` call
 * `EnrichmentService`.
 */
@Module({
  imports: [SystemConfigsModule],
  providers: [
    ...TARGETS,
    ...PROVIDERS,
    {
      provide: ENRICHMENT_TARGETS,
      useFactory: (...targets: unknown[]) => targets,
      inject: TARGETS,
    },
    {
      provide: ENRICHMENT_PROVIDERS,
      useFactory: (...providers: unknown[]) => providers,
      inject: PROVIDERS,
    },
    EnrichmentRegistry,
    EnrichmentService,
  ],
  exports: [EnrichmentService],
})
export class EnrichmentModule {}
