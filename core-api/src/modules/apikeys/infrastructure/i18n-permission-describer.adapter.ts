import type { I18nPath, I18nTranslations } from '@/i18n/i18n.generated';
import { Injectable } from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import { WorkspacePermissionGroupsService } from '../../workspaces/workspace-permission-groups.service';
import type { PermissionDescriber } from '../application/permission-describer.port';

const NAMESPACE = 'permissions';

/**
 * Adapter of the describer port onto the `permissions` i18n namespace, with
 * the English `description` of permission-catalog.json as the safety net.
 * The texts are static files, so the English map is read once; nothing about
 * a member's permissions is cached here.
 */
@Injectable()
export class I18nPermissionDescriber implements PermissionDescriber {
  private english: Map<string, string> | undefined;

  constructor(
    private readonly i18n: I18nService<I18nTranslations>,
    private readonly permissionGroups: WorkspacePermissionGroupsService,
  ) {}

  describe(keys: string[], lang: string): Record<string, string> {
    return Object.fromEntries(
      keys.map((key) => [
        key,
        this.translated(key, lang) ?? this.englishFor(key) ?? key,
      ]),
    );
  }

  /** The translation, or undefined when there is none (nestjs-i18n answers the key path then). */
  private translated(key: string, lang: string): string | undefined {
    const path = `${NAMESPACE}.${key}`;
    try {
      const text: unknown = this.i18n.translate(path as I18nPath, { lang });
      return typeof text === 'string' && text.trim() !== '' && text !== path
        ? text
        : undefined;
    } catch {
      return undefined;
    }
  }

  private englishFor(key: string): string | undefined {
    this.english ??= new Map(
      this.permissionGroups
        .getPermissionCatalog()
        .flatMap(({ resource, actions }) =>
          actions.map(
            ({ action, description }) =>
              [`${resource}.${action}`, description] as const,
          ),
        ),
    );
    return this.english.get(key);
  }
}
