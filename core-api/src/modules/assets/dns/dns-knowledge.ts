import { readFileSync } from 'fs';
import { resolve } from 'path';
import { z } from 'zod';

/**
 * Declarative knowledge about DNS records: ordering, which host suffixes belong
 * to which provider, how to read SPF and domain-verification TXT values.
 * It lives in `resources/knowledge/dns-records.json` so extending it is a data
 * change, never a code change.
 */
const regexSource = z.string().refine(
  (source) => {
    try {
      new RegExp(source);
      return true;
    } catch {
      return false;
    }
  },
  { message: 'must be a valid regular expression' },
);

const dnsKnowledgeSchema = z.object({
  /** Display order of record types; unlisted types follow alphabetically. */
  typeOrder: z.array(z.string().min(1)),
  /** Record types whose values are IP addresses worth a geo/ISP lookup. */
  geoTypes: z.array(z.string().min(1)),
  hostProviders: z.object({
    /** Record types whose value is a hostname. */
    types: z.array(z.string().min(1)),
    /** Lower-case host suffix -> provider; first match wins. */
    rules: z.array(
      z.object({ suffix: z.string().min(1), name: z.string().min(1) }),
    ),
  }),
  txt: z.object({
    spf: z.object({
      prefix: z.string().min(1),
      /** `all` qualifier -> policy mode (the key is the qualifier character). */
      qualifiers: z.record(z.string(), z.string().min(1)),
      /** Mode when the record has no `all` mechanism. */
      defaultMode: z.string().min(1),
    }),
    verification: z.object({
      prefixes: z.array(
        z.object({ prefix: z.string().min(1), name: z.string().min(1) }),
      ),
      /** Case-insensitive patterns marking a verification token of unknown issuer. */
      genericPatterns: z.array(regexSource),
    }),
  }),
});

export type DnsKnowledge = z.infer<typeof dnsKnowledgeSchema>;

/** Validates a raw document; throws with the offending field path. */
export function parseDnsKnowledge(raw: unknown): DnsKnowledge {
  const result = dnsKnowledgeSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid DNS knowledge base: ${issues}`);
  }
  return result.data;
}

/** Knows nothing: records are grouped alphabetically and left unannotated. */
export const EMPTY_DNS_KNOWLEDGE: DnsKnowledge = {
  typeOrder: [],
  geoTypes: [],
  hostProviders: { types: [], rules: [] },
  txt: {
    spf: { prefix: 'v=spf1', qualifiers: {}, defaultMode: 'neutral' },
    verification: { prefixes: [], genericPatterns: [] },
  },
};

let cached: DnsKnowledge | undefined;

/** Reads and validates the shipped knowledge file once per process. */
export function loadDnsKnowledge(): DnsKnowledge {
  cached ??= parseDnsKnowledge(
    JSON.parse(
      readFileSync(
        resolve(process.cwd(), 'resources', 'knowledge', 'dns-records.json'),
        'utf8',
      ),
    ),
  );
  return cached;
}
