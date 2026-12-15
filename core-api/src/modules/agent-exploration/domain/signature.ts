import { createHash } from 'node:crypto';

/** NFKC, lower case, whitespace collapsed: two spellings of one thing compare equal */
export function normalizeSignatureText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

const hash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 32);

/** A fact is its key when it has one, otherwise its text */
export function factSignature(fact: { key?: string; value: string }): string {
  const key = fact.key ? normalizeSignatureText(fact.key) : '';
  return key ? `fact:${key}` : `fact:${hash(normalizeSignatureText(fact.value))}`;
}

/** A candidate is where it is and what kind it is: assets, class (else title) and location */
export function candidateSignature(candidate: {
  assetIds: readonly string[];
  class?: string;
  title: string;
  location?: string;
}): string {
  const assets = [...new Set(candidate.assetIds)].sort().join(',');
  const kind = normalizeSignatureText(candidate.class || candidate.title);
  const location = normalizeSignatureText(candidate.location ?? '');
  return `cand:${hash(`${assets}|${kind}|${location}`)}`;
}
