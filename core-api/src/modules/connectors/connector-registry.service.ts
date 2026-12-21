import {
  parseConnectorImageRegistry,
  rewriteConnectorImage,
} from '@/common/config/connector-image-registry';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import * as fs from 'fs/promises';
import * as path from 'path';
import type { ManifestCapability } from '../tools/tool-categories';

export interface ConnectorManifestEntry {
  name: string;
  slug: string;
  version: string;
  image: string;
  author?: string;
  pricingTier?: string[];
  shortDescription?: string;
  description?: string;
  homepage?: string;
  repositoryUrl?: string;
  supportUrl?: string;
  /** Ordered modes; each declares its own target types and inputs schema. */
  capabilities: ManifestCapability[];
  /** When true the AI agent exposes this connector as its own callable tool. */
  agentTool?: boolean;
  /**
   * True for the connectors that replace former built-in tools: every workspace
   * gets a `workspace_tools` row for them (at creation and at tool sync), and
   * they cannot be uninstalled.
   */
  preinstalled?: boolean;
  /**
   * Slugs this connector used to have. The tools table keeps the rows under the
   * old names (their jobs and findings reference them), so lookups by an old
   * slug resolve to this entry and the sync never treats those rows as orphans.
   */
  formerSlugs?: string[];
  configSchema?: Record<string, unknown>;
  /** "direct" skips the worker egress proxy (raw port scanners); omitted = proxy. */
  egress?: 'proxy' | 'direct';
  /**
   * True when the connector reads its config from ExecuteJob (SDK
   * `connector.LoadConfig`), so the worker keeps it out of the container env.
   */
  configInband?: boolean;
  /**
   * Set on the one connector whose image also serves the agent browser (an
   * MCP server on the port the worker and the image fix between them, not
   * named here). `tools` is the server's `tools/list` output.
   */
  agentBrowser?: {
    protocol: 'mcp';
    readOnly: string[];
    tools: AgentBrowserTool[];
  };
  [key: string]: unknown;
}

export interface AgentBrowserTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface AgentBrowser {
  image: string;
  tools: readonly AgentBrowserTool[];
  readOnly: ReadonlySet<string>;
}

export interface ConnectorManifest {
  generatedAt: string;
  connectors: ConnectorManifestEntry[];
}

/**
 * Scheduling resource defaults resolved from a connector manifest entry.
 * The worker enforces them via the Docker HostConfig (CPU/memory) and its
 * auto-cancel timer (timeout).
 */
export interface ResourceDefaults {
  cpu: string;
  memory: string;
  timeoutSeconds: number;
}

// Fallback when a manifest entry omits or invalidates resourceDefaults —
// matches the manifest convention (oasm-connectors manifests use 500m/512Mi/600s).
const DEFAULT_RESOURCE_DEFAULTS: ResourceDefaults = {
  cpu: '500m',
  memory: '512Mi',
  timeoutSeconds: 600,
};

// CPU accepts millicores ("500m") or plain cores ("1", "0.5").
const CPU_PATTERN = /^[0-9]+(\.[0-9]+)?m?$/;
// Memory accepts binary/decimal suffixes (Mi/Gi/Ki/M/G/K) or bare byte counts.
// Integer only — the worker parser rejects fractional values.
const MEMORY_PATTERN = /^[0-9]+(Mi|Gi|Ki|M|G|K)?$/;

function isValidCPU(value: unknown): value is string {
  return typeof value === 'string' && CPU_PATTERN.test(value);
}

function isValidMemory(value: unknown): value is string {
  return typeof value === 'string' && MEMORY_PATTERN.test(value);
}

function parseResourceDefaults(entry: ConnectorManifestEntry): ResourceDefaults {
  const raw = entry.resourceDefaults;
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_RESOURCE_DEFAULTS };
  }
  const rd = raw as Record<string, unknown>;
  const cpu = isValidCPU(rd.cpu) ? rd.cpu : DEFAULT_RESOURCE_DEFAULTS.cpu;
  const memory = isValidMemory(rd.memory)
    ? rd.memory
    : DEFAULT_RESOURCE_DEFAULTS.memory;
  const timeout =
    typeof rd.timeoutSeconds === 'number' &&
    Number.isInteger(rd.timeoutSeconds) &&
    rd.timeoutSeconds > 0
      ? rd.timeoutSeconds
      : DEFAULT_RESOURCE_DEFAULTS.timeoutSeconds;
  return { cpu, memory, timeoutSeconds: timeout };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseAgentBrowserTool(value: unknown): AgentBrowserTool | null {
  if (!isPlainObject(value)) return null;
  const { name, description, inputSchema } = value;
  if (typeof name !== 'string' || !name) return null;
  if (typeof description !== 'string' || !isPlainObject(inputSchema)) return null;
  return { name, description, inputSchema };
}

/**
 * Lenient like `parseResourceDefaults`: malformed tools and read-only names
 * that are not exposed tools are dropped; null when nothing usable is left.
 */
function parseAgentBrowser(entry: ConnectorManifestEntry): AgentBrowser | null {
  const raw: unknown = entry.agentBrowser;
  if (!isPlainObject(raw) || raw.protocol !== 'mcp' || !Array.isArray(raw.tools)) {
    return null;
  }
  if (typeof entry.image !== 'string' || !entry.image) return null;
  const tools = raw.tools
    .map(parseAgentBrowserTool)
    .filter((tool): tool is AgentBrowserTool => tool !== null);
  if (tools.length === 0) return null;
  const names = new Set(tools.map((tool) => tool.name));
  const readOnly = new Set(
    (Array.isArray(raw.readOnly) ? raw.readOnly : []).filter(
      (name): name is string => typeof name === 'string' && names.has(name),
    ),
  );
  return { image: entry.image, tools, readOnly };
}

@Injectable()
export class ConnectorRegistryService implements OnModuleInit {
  private readonly logger = new Logger(ConnectorRegistryService.name);
  private readonly connectorsBySlug = new Map<string, ConnectorManifestEntry>();
  private readonly resourceDefaultsBySlug = new Map<string, ResourceDefaults>();
  /** Former slug → the slug of the entry that replaced it (see formerSlugs). */
  private readonly currentSlugByFormerSlug = new Map<string, string>();
  private agentBrowser: AgentBrowser | null = null;

  async onModuleInit(): Promise<void> {
    // Validated before the manifest is read: a bad value refuses to boot even
    // when the manifest is missing.
    const imageRegistry = parseConnectorImageRegistry(process.env.CONNECTOR_IMAGE_REGISTRY);
    const manifestPath = path.resolve(
      process.cwd(),
      'resources',
      'connectors',
      'manifest.json',
    );

    let raw: string;
    try {
      raw = await fs.readFile(manifestPath, 'utf-8');
    } catch {
      this.logger.warn(
        `Connector manifest not found at ${manifestPath} — connector registry empty. Run task sync-connectors to populate.`,
      );
      return;
    }

    let manifest: ConnectorManifest;
    try {
      manifest = JSON.parse(raw) as ConnectorManifest;
    } catch {
      this.logger.warn(
        `Connector manifest at ${manifestPath} contains invalid JSON — connector registry empty.`,
      );
      return;
    }

    if (!Array.isArray(manifest.connectors) || manifest.connectors.length === 0) {
      this.logger.warn(
        `Connector manifest at ${manifestPath} must contain a non-empty "connectors" array — connector registry empty.`,
      );
      return;
    }

    for (const raw of manifest.connectors) {
      // Rewritten here, once, so every consumer (job dispatch, agent tool
      // runs, browser commands, API responses) sees the mirrored image.
      const entry =
        typeof raw.image === 'string'
          ? { ...raw, image: rewriteConnectorImage(raw.image, imageRegistry) }
          : raw;
      this.connectorsBySlug.set(entry.slug, entry);
      this.resourceDefaultsBySlug.set(entry.slug, parseResourceDefaults(entry));
      if (entry.agentBrowser !== undefined) this.loadAgentBrowser(entry);
    }
    // After the loop, so a real slug always wins over somebody's former slug.
    for (const entry of this.connectorsBySlug.values()) {
      const formerSlugs: unknown = entry.formerSlugs;
      if (!Array.isArray(formerSlugs)) continue;
      for (const former of formerSlugs) {
        if (
          typeof former === 'string' &&
          former !== '' &&
          !this.connectorsBySlug.has(former) &&
          !this.currentSlugByFormerSlug.has(former)
        ) {
          this.currentSlugByFormerSlug.set(former, entry.slug);
        }
      }
    }

    this.logger.log(
      `Connector registry loaded ${this.connectorsBySlug.size} connector(s) from manifest` +
        (imageRegistry ? `, images under ${imageRegistry}` : ''),
    );
  }

  private loadAgentBrowser(entry: ConnectorManifestEntry): void {
    if (this.agentBrowser) {
      this.logger.warn(
        `Connector ${entry.slug} also declares agentBrowser — ignored, the first valid one is used.`,
      );
      return;
    }
    this.agentBrowser = parseAgentBrowser(entry);
    if (!this.agentBrowser) {
      this.logger.warn(
        `Connector ${entry.slug} has an invalid agentBrowser — ignored.`,
      );
    }
  }

  /**
   * The agent browser from the manifest entry that declares `agentBrowser`
   * (found by that field, not by slug), with the registry-rewritten image.
   * Null when no entry declares a valid one.
   */
  getAgentBrowser(): AgentBrowser | null {
    return this.agentBrowser;
  }

  /** The entry for a slug, or for the connector that replaced that former slug. */
  getConnector(slug: string): ConnectorManifestEntry | null {
    return (
      this.connectorsBySlug.get(slug) ??
      this.connectorsBySlug.get(this.currentSlugByFormerSlug.get(slug) ?? '') ??
      null
    );
  }

  /** Slugs some connector used to have; their tool rows are kept, not synced. */
  getFormerSlugs(): string[] {
    return [...this.currentSlugByFormerSlug.keys()];
  }

  isFormerSlug(slug: string): boolean {
    return this.currentSlugByFormerSlug.has(slug);
  }

  getAllConnectors(): ConnectorManifestEntry[] {
    return Array.from(this.connectorsBySlug.values());
  }

  /**
   * Connectors opt-in to the AI agent as callable tools. Requires both the
   * `agentTool` flag and an image — a flag without an image would advertise a
   * tool that can never dispatch to a worker.
   */
  getAgentConnectors(): ConnectorManifestEntry[] {
    return this.getAllConnectors().filter(
      (entry) => entry.agentTool === true && !!entry.image,
    );
  }

  /**
   * Distinct images of the preinstalled connectors, in manifest order: the
   * ones every workspace uses, which workers pull ahead of their first job.
   */
  getPreinstalledImages(): string[] {
    const images = this.getAllConnectors()
      .filter((entry) => entry.preinstalled === true && !!entry.image)
      .map((entry) => entry.image);
    return [...new Set(images)];
  }

  /**
   * Returns the manifest resource defaults for a connector slug, falling back
   * to the platform defaults (500m/512Mi/600s) when the entry omits or
   * invalidates them, or the slug is unknown.
   */
  getResourceDefaults(slug: string): ResourceDefaults {
    const current = this.currentSlugByFormerSlug.get(slug) ?? slug;
    return (
      this.resourceDefaultsBySlug.get(current) ?? { ...DEFAULT_RESOURCE_DEFAULTS }
    );
  }

  /**
   * Returns the connector configSchema.
   * Returns null when the connector is unknown or has neither schema.
   */
  getConnectorSchema(slug: string): Record<string, unknown> | null {
    const entry = this.getConnector(slug);
    if (!entry) return null;
    return entry.configSchema ?? null;
  }

  /**
   * Whether a connector cannot run without a profile or inline config: only
   * when its configSchema lists required fields. No schema, or one whose
   * fields are all optional, runs on the connector's own defaults.
   */
  requiresConfig(slug: string): boolean {
    const required = this.getConnectorSchema(slug)?.required;
    return Array.isArray(required) && required.length > 0;
  }

  /**
   * Returns the effective schema plus its source for the given connector.
   * source is 'configSchema' | null.
   */
  getEffectiveSchema(
    slug: string,
  ): { schema: Record<string, unknown> | null; source: 'configSchema' | null } {
    const entry = this.getConnector(slug);
    if (!entry) return { schema: null, source: null };
    if (entry.configSchema) return { schema: entry.configSchema, source: 'configSchema' };
    return { schema: null, source: null };
  }
}
