import {
  encrypt,
  isEncryptedWithActiveKek,
} from '@/common/utils/encryption.util';
import {
  decryptWithDEK,
  encryptWithDEK,
  needsReencryption,
  unwrapDEK,
  wrapDEK,
} from '@/common/utils/workspace-encryption.util';
import { Lock } from '@/services/redis/lock.decorator';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { WorkspaceEncryptionService } from './workspace-encryption.service';

type Reencrypt = (secret: string) => string;

/** A column holding secrets, and how to reach each secret in its value */
interface SecretColumn {
  table: string;
  column: string;
  jsonb: boolean;
  /** System-wide tables have no workspace, so their secrets use the KEK */
  systemWide?: boolean;
  /** For a table without a workspaceId column: SELECT id, "workspaceId", value */
  rows?: string;
  map: (value: unknown, reencrypt: Reencrypt) => unknown;
}

/** Top-level string fields of a config object; ciphertext is found by format */
const mapConfigStrings = (value: unknown, reencrypt: Reencrypt) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(
        Object.entries(value).map(([field, fieldValue]) => [
          field,
          typeof fieldValue === 'string' ? reencrypt(fieldValue) : fieldValue,
        ]),
      )
    : value;

/** Every column that stores encrypted credentials */
export const SECRET_COLUMNS: SecretColumn[] = [
  {
    table: 'agent_llm_configs',
    column: 'apiKey',
    jsonb: false,
    map: (value, reencrypt) =>
      typeof value === 'string' ? reencrypt(value) : value,
  },
  {
    table: 'workspace_proxies',
    column: 'username',
    jsonb: false,
    map: (value, reencrypt) =>
      typeof value === 'string' ? reencrypt(value) : value,
  },
  {
    table: 'workspace_proxies',
    column: 'password',
    jsonb: false,
    map: (value, reencrypt) =>
      typeof value === 'string' ? reencrypt(value) : value,
  },
  {
    table: 'workspace_proxies',
    column: 'headers',
    jsonb: true,
    map: (value, reencrypt) =>
      Array.isArray(value)
        ? value.map((header: unknown) => {
            const secret = (header as { value?: unknown } | null)?.value;
            return typeof secret === 'string'
              ? { ...(header as object), value: reencrypt(secret) }
              : header;
          })
        : value,
  },
  {
    table: 'agent_configs',
    column: 'searchProviders',
    jsonb: true,
    map: (value, reencrypt) =>
      Array.isArray(value)
        ? value.map((provider: unknown) => {
            const apiKey = (provider as { apiKey?: unknown } | null)?.apiKey;
            return typeof apiKey === 'string'
              ? { ...(provider as object), apiKey: reencrypt(apiKey) }
              : provider;
          })
        : value,
  },
  {
    table: 'integrations',
    column: 'config',
    jsonb: true,
    map: mapConfigStrings,
  },
  {
    table: 'tool_config_profiles',
    column: 'config',
    jsonb: true,
    map: mapConfigStrings,
  },
  {
    // A connector job's resolved config (JobsRegistryService.createNewJob)
    table: 'jobs',
    column: 'config',
    jsonb: true,
    rows: `SELECT j.id, tg."workspaceId", j.config AS value
             FROM jobs j
             JOIN assets a ON a.id = j."assetId"
             JOIN targets tg ON tg.id = a."targetId"
            WHERE j.config IS NOT NULL`,
    map: mapConfigStrings,
  },
  {
    // An SSO provider's OAuth client secret (admin/sso)
    table: 'sso_providers',
    column: 'clientSecret',
    jsonb: false,
    systemWide: true,
    map: (value, reencrypt) =>
      typeof value === 'string' ? reencrypt(value) : value,
  },
  {
    // The SMTP password or API key (system-configs.service.ts), and every
    // enrichment provider credential (enrichment.service.ts), also those
    // still in the CVE-only section of the first release
    table: 'system_configs',
    column: 'settings',
    jsonb: true,
    systemWide: true,
    map: (value, reencrypt) => {
      const sections = value as Record<
        string,
        Record<string, unknown> | undefined
      > | null;
      if (!sections) return value;
      const reencryptFields = (
        section: string,
        fields: (section: Record<string, unknown>) => string[],
      ) => {
        const current = sections[section];
        if (!current) return {};
        const secrets = Object.fromEntries(
          fields(current)
            .filter((field) => typeof current[field] === 'string' && current[field])
            .map((field) => [field, reencrypt(current[field] as string)]),
        );
        return Object.keys(secrets).length
          ? { [section]: { ...current, ...secrets } }
          : {};
      };
      const changed = {
        ...reencryptFields('mailServer', () => ['password']),
        ...reencryptFields('enrichmentCredentials', (s) => Object.keys(s)),
        ...reencryptFields('cveEnrichment', () => ['nvdApiKey', 'githubToken']),
      };
      return Object.keys(changed).length ? { ...sections, ...changed } : value;
    },
  },
];

/** Rows an UPDATE changed; TypeORM's postgres driver returns `[rows, count]` */
const affectedRows = (result: unknown): number =>
  Array.isArray(result) && typeof result[1] === 'number' ? result[1] : 0;

interface UpgradeCounts {
  rewrapped: number;
  reencrypted: number;
  /** Ciphertexts no key in ENCRYPTION_KEYS opens; left as they are */
  unreadable: number;
}

/**
 * Brings stored secrets up to the current encryption at boot: re-wraps every
 * workspace DEK with the active KEK, then rewrites stored credentials still in
 * an older format (AES-CBC, or a KEK that is no longer active) as AES-GCM.
 * Once it reports nothing unreadable, keys before the active one can leave
 * ENCRYPTION_KEYS. A value that does not decrypt is never touched.
 */
@Injectable()
export class EncryptionUpgradeService implements OnApplicationBootstrap {
  private readonly logger = new Logger(EncryptionUpgradeService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly workspaceEncryption: WorkspaceEncryptionService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.upgrade();
    } catch (error) {
      this.logger.error(
        'Encryption upgrade failed; stored secrets stay readable as they are',
        error instanceof Error ? error.stack : error,
      );
    }
  }

  /** One instance at a time; the others skip it */
  @Lock('encryption-upgrade', { ttl: 10 * 60_000 })
  async upgrade(): Promise<UpgradeCounts | undefined> {
    const counts: UpgradeCounts = {
      rewrapped: 0,
      reencrypted: 0,
      unreadable: 0,
    };
    await this.rewrapDeks(counts);
    for (const column of SECRET_COLUMNS) {
      await this.reencryptColumn(column, counts);
    }

    const { rewrapped, reencrypted, unreadable } = counts;
    if (rewrapped || reencrypted) {
      this.logger.log(
        `Re-encrypted with the active key: ${rewrapped} workspace DEK(s), ${reencrypted} stored secret(s)`,
      );
    }
    if (unreadable) {
      this.logger.warn(
        `${unreadable} stored secret(s) could not be decrypted with ENCRYPTION_KEYS and were left as they are; keep every key they may need`,
      );
    } else if (rewrapped || reencrypted) {
      this.logger.log(
        'Every stored secret now uses the active key; earlier ENCRYPTION_KEYS entries are no longer needed',
      );
    }
    return counts;
  }

  private async rewrapDeks(counts: UpgradeCounts): Promise<void> {
    const rows: { id: string; dek: string }[] = await this.dataSource.query(
      'SELECT id, dek FROM workspaces WHERE dek IS NOT NULL',
    );
    for (const { id, dek } of rows) {
      if (isEncryptedWithActiveKek(dek)) continue;
      let rewrapped: string;
      try {
        // Same DEK bytes, so data encrypted with it stays valid
        rewrapped = wrapDEK(unwrapDEK(dek));
      } catch {
        counts.unreadable++;
        continue;
      }
      // Skipped when the row changed meanwhile
      const result: unknown = await this.dataSource.query(
        'UPDATE workspaces SET dek = $1 WHERE id = $2 AND dek = $3',
        [rewrapped, id, dek],
      );
      counts.rewrapped += affectedRows(result);
    }
  }

  private async reencryptColumn(
    { table, column, jsonb, systemWide, rows: rowsQuery, map }: SecretColumn,
    counts: UpgradeCounts,
  ): Promise<void> {
    const workspace = systemWide ? 'NULL' : '"workspaceId"';
    const rows: { id: string; workspaceId: string | null; value: unknown }[] =
      await this.dataSource.query(
        rowsQuery ??
          `SELECT id, ${workspace} AS "workspaceId", "${column}" AS value FROM "${table}" WHERE "${column}" IS NOT NULL`,
      );

    for (const { id, workspaceId, value } of rows) {
      const dek = workspaceId
        ? await this.workspaceEncryption.getDEK(workspaceId)
        : null;
      let changed = 0;
      const next = map(value, (secret) => {
        if (!needsReencryption(secret, dek)) return secret;
        try {
          const plain = decryptWithDEK(secret, dek);
          changed++;
          return dek ? encryptWithDEK(plain, dek) : encrypt(plain);
        } catch {
          counts.unreadable++;
          return secret;
        }
      });
      if (!changed) continue;

      const cast = jsonb ? '::jsonb' : '';
      const serialize = (v: unknown) => (jsonb ? JSON.stringify(v) : v);
      // Skipped when the row changed meanwhile
      const result: unknown = await this.dataSource.query(
        `UPDATE "${table}" SET "${column}" = $1${cast} WHERE id = $2 AND "${column}" = $3${cast}`,
        [serialize(next), id, serialize(value)],
      );
      if (affectedRows(result)) counts.reencrypted += changed;
    }
  }
}
