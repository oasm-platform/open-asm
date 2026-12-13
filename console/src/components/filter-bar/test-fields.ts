// Registry used by the query-language tests. Not imported by production code.
import type { FieldConfig } from './field-registry';

const label = (k: string) => `test.${k}`;

export const TEST_FIELDS: FieldConfig[] = [
  { key: 'status', qualifier: 'status', type: 'enum', operators: ['eq', 'neq', 'in', 'notIn'], enumValues: ['open', 'closed', 'fixed'], nullable: false, isFlags: [{ name: 'open', value: 'open' }], labelKey: label('status') },
  { key: 'severity', qualifier: 'severity', aliases: ['sev'], type: 'enum', operators: ['eq', 'neq', 'in', 'notIn'], enumValues: ['critical', 'high', 'medium', 'low', 'info'], nullable: false, labelKey: label('severity') },
  { key: 'discoveredBy', qualifier: 'discovered-by', type: 'enum', operators: ['eq', 'neq', 'in', 'notIn'], enumValues: ['manual', 'tool', 'ai agent'], nullable: false, labelKey: label('discoveredBy') },
  { key: 'name', qualifier: 'name', type: 'text', operators: ['eq', 'neq', 'contains', 'notContains', 'in', 'notIn'], nullable: false, labelKey: label('name') },
  { key: 'host', qualifier: 'host', type: 'text', lowercase: true, operators: ['eq', 'neq', 'contains', 'notContains', 'in', 'notIn'], nullable: false, labelKey: label('host') },
  { key: 'tag', qualifier: 'tag', type: 'text', operators: ['eq', 'neq', 'contains', 'notContains', 'in', 'notIn'], nullable: true, suggest: { kind: 'remote', id: 'tags' }, labelKey: label('tag') },
  { key: 'cve', qualifier: 'cve', type: 'text', operators: ['eq', 'neq', 'in', 'notIn'], nullable: true, labelKey: label('cve') },
  { key: 'url', qualifier: 'url', type: 'text', operators: ['eq', 'contains', 'notContains'], nullable: false, labelKey: label('url') },
  {
    key: 'port', qualifier: 'port', type: 'number', operators: ['eq', 'neq', 'in', 'notIn', 'gt', 'gte', 'lt', 'lte'], nullable: true,
    validate: (v) => (Number(v) >= 0 && Number(v) <= 65535 && Number.isInteger(Number(v)) ? null : 'Port must be between 0 and 65535'), labelKey: label('port'),
  },
  { key: 'statusCode', qualifier: 'status-code', type: 'number', operators: ['eq', 'in', 'gte', 'lte'], nullable: false, labelKey: label('statusCode') },
  { key: 'cvss', qualifier: 'cvss', type: 'number', operators: ['eq', 'gt', 'gte', 'lt', 'lte'], nullable: true, labelKey: label('cvss') },
  { key: 'ip', qualifier: 'ip', type: 'ip', operators: ['eq', 'neq', 'in', 'notIn', 'inSubnet', 'contains'], nullable: true, labelKey: label('ip') },
  { key: 'created', qualifier: 'created', type: 'date', operators: ['gt', 'gte', 'lt', 'lte'], nullable: false, labelKey: label('created') },
  { key: 'isNew', qualifier: 'new', type: 'boolean', operators: ['eq'], nullable: false, isFlags: [{ name: 'new' }], labelKey: label('isNew') },
  { key: 'overdue', qualifier: 'overdue', type: 'boolean', operators: ['eq'], nullable: false, isFlags: [{ name: 'overdue' }], labelKey: label('overdue') },
  { key: 'target', qualifier: 'target', type: 'uuid', operators: ['eq', 'neq', 'in', 'notIn'], nullable: false, labelKey: label('target') },
];
