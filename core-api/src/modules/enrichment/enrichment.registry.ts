import type { EnrichmentTarget } from '@/common/enums/enum';
import { NotFoundError } from '@/common/errors/domain.errors';
import { Inject, Injectable } from '@nestjs/common';
import {
  ENRICHMENT_PROVIDERS,
  ENRICHMENT_TARGETS,
  type EnrichmentProvider,
  type EnrichmentTargetDefinition,
} from './enrichment.types';

/**
 * Every target and provider the code knows, as registered under
 * {@link ENRICHMENT_TARGETS} and {@link ENRICHMENT_PROVIDERS}. Providers keep
 * their registration order, which is their default priority.
 */
@Injectable()
export class EnrichmentRegistry {
  private readonly targetsById = new Map<
    EnrichmentTarget,
    EnrichmentTargetDefinition
  >();
  private readonly providersById = new Map<string, EnrichmentProvider>();

  constructor(
    @Inject(ENRICHMENT_TARGETS) targets: EnrichmentTargetDefinition[],
    @Inject(ENRICHMENT_PROVIDERS) providers: EnrichmentProvider[],
  ) {
    for (const target of targets) {
      this.targetsById.set(target.target, target);
    }
    for (const provider of providers) {
      if (this.providersById.has(provider.id)) {
        throw new Error(`Enrichment provider id "${provider.id}" is registered twice`);
      }
      if (!this.targetsById.has(provider.target)) {
        throw new Error(
          `Enrichment provider "${provider.id}" is for target "${provider.target}", which is not registered`,
        );
      }
      this.providersById.set(provider.id, provider);
    }
  }

  /** Registered targets, in registration order. */
  targets(): EnrichmentTargetDefinition[] {
    return [...this.targetsById.values()];
  }

  /** @throws NotFoundError for a target no module registered */
  target(id: string): EnrichmentTargetDefinition {
    const target = this.targetsById.get(id as EnrichmentTarget);
    if (!target) throw new NotFoundError(`Unknown enrichment target "${id}"`);
    return target;
  }

  /** The target's providers in default priority order. */
  providers(target: EnrichmentTarget): EnrichmentProvider[] {
    return [...this.providersById.values()].filter(
      (provider) => provider.target === target,
    );
  }

  provider(id: string): EnrichmentProvider | undefined {
    return this.providersById.get(id);
  }

  /** @throws NotFoundError when the provider is unknown or of another target */
  providerOf(target: EnrichmentTarget, id: string): EnrichmentProvider {
    const provider = this.providersById.get(id);
    if (!provider || provider.target !== target) {
      throw new NotFoundError(`Unknown ${target} enrichment provider "${id}"`);
    }
    return provider;
  }
}
