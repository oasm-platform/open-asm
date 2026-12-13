import { describe, expect, it } from 'vitest';
import { conditionError } from '@/components/filter-builder/filter-model';
import { ASSET_FILTER_FIELDS, assetFilterFieldsFor } from './asset-filter-fields';

describe('ASSET_FILTER_FIELDS validation', () => {
  const err = (field: string, op: string, value: string | string[]) =>
    conditionError({ field, op: op as never, value }, ASSET_FILTER_FIELDS);
  it('mirrors the server operator matrix', () => {
    expect(ASSET_FILTER_FIELDS.map((f) => f.key)).toEqual(
      ['host', 'port', 'ip', 'country', 'tech', 'url', 'statusCode', 'tlsHost', 'tag', 'isNew', 'hasServices', 'project']);
    expect(err('port', 'contains', '80')).toBe('Operator not supported');
  });
  it('validates ip, cidr, port and status code values', () => {
    expect(err('ip', 'eq', '1.2.3.4')).toBeNull();
    expect(err('ip', 'eq', '1.2.3')).toMatch(/IP/);
    expect(err('ip', 'inSubnet', ['10.0.0.0/8', '2001:db8::/32'])).toBeNull();
    expect(err('ip', 'inSubnet', ['10.0.0.0/40'])).toMatch(/CIDR/);
    expect(err('ip', 'eq', 'fe80::1%eth0')).toMatch(/IP/);
    expect(err('ip', 'inSubnet', ['fe80::1%eth0/64'])).toMatch(/CIDR/);
    expect(err('port', 'eq', '70000')).toMatch(/port/i);
    expect(err('statusCode', 'eq', '20')).toMatch(/status/i);
  });
  it('accepts upper-case ISO country codes with eq/neq/in/notIn only', () => {
    expect(err('country', 'eq', 'VN')).toBeNull();
    expect(err('country', 'in', ['VN', 'US'])).toBeNull();
    expect(err('country', 'notIn', ['DE'])).toBeNull();
    expect(err('country', 'eq', 'vn')).toMatch(/country code/);
    expect(err('country', 'eq', 'VNM')).toMatch(/country code/);
    expect(err('country', 'contains', 'VN')).toBe('Operator not supported');
  });
  it('allows url in/notIn and requires a project uuid', () => {
    expect(err('url', 'in', ['https://a/x'])).toBeNull();
    expect(err('url', 'notIn', ['https://a/x'])).toBeNull();
    expect(err('project', 'eq', 'my project')).toBe('Pick a project from the list');
    expect(err('project', 'eq', '123e4567-e89b-12d3-a456-426614174000')).toBeNull();
  });
  it('offers New as a true/false equality only', () => {
    expect(err('isNew', 'eq', 'true')).toBeNull();
    expect(err('isNew', 'eq', 'false')).toBeNull();
    expect(err('isNew', 'eq', 'yes')).toMatch(/true or false/);
    expect(err('isNew', 'in', ['true'])).toBe('Operator not supported');
  });
});

describe('assetFilterFieldsFor', () => {
  const keys = (tab: string, applied?: Parameters<typeof assetFilterFieldsFor>[1]) =>
    assetFilterFieldsFor(tab, applied).map((f) => f.key);
  it('offers hasServices on the Hosts tab only', () => {
    expect(keys('host')).toContain('hasServices');
    expect(keys('service')).not.toContain('hasServices');
    expect(keys('port')).toEqual(ASSET_FILTER_FIELDS.map((f) => f.key).filter((k) => k !== 'hasServices'));
  });
  it('keeps hasServices on other tabs while the applied filter uses it', () => {
    const applied = { logic: 'and' as const, items: [{ logic: 'or' as const, conditions: [{ field: 'hasServices', op: 'eq' as const, value: 'true' }] }] };
    expect(keys('service', applied)).toContain('hasServices');
  });
  it('accepts hasServices as a true/false equality only', () => {
    const err = (op: string, value: string | string[]) =>
      conditionError({ field: 'hasServices', op: op as never, value }, ASSET_FILTER_FIELDS);
    expect(err('eq', 'true')).toBeNull();
    expect(err('eq', 'false')).toBeNull();
    expect(err('eq', 'yes')).toMatch(/true or false/);
    expect(err('in', ['true'])).toBe('Operator not supported');
  });
});
