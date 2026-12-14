import { describe, expect, it } from 'vitest';
import { normalizeQuery } from './query-language';
import { clearQualifier, rawValueOf, removeTermAt, setQualifierValue, splitTerms, toggleQualifierValue, valuesOf } from './query-edit';
import { TEST_FIELDS as F } from './test-fields';

describe('splitTerms', () => {
  it('splits field terms, negation, lists, quoted values and free text', () => {
    const terms = splitTerms('-status:closed sev:high,"a b" hello has:tag', F);
    expect(terms.map((t) => [t.kind, t.negated, t.qualifier, t.owner, t.items.map((i) => i.raw)])).toEqual([
      ['field', true, 'status', 'f:status', ['closed']],
      ['field', false, 'sev', 'f:severity', ['high', '"a b"']],
      ['text', false, '', '', []],
      ['field', false, 'has', 'r:has', ['tag']],
    ]);
  });

  it('reports offsets into the original string', () => {
    const q = 'a   status:open';
    const [, field] = splitTerms(q, F);
    expect(q.slice(field.start, field.end)).toBe('status:open');
  });
});

describe('valuesOf / rawValueOf', () => {
  it('reads plain values through aliases and decodes quotes', () => {
    expect(valuesOf('sev:high,"x\\"y" host:a', F, 'severity')).toEqual(['high', 'x"y']);
  });

  it('shows the values of the first plain term only: a second term of the same qualifier is an AND, not more choices', () => {
    expect(valuesOf('severity:high severity:low', F, 'severity')).toEqual(['high']);
    expect(valuesOf('severity:~x severity:low severity:high', F, 'severity')).toEqual(['low']);
    // is: / has: flags are separate terms by design
    expect(valuesOf('is:new is:overdue', F, 'is')).toEqual(['new', 'overdue']);
  });

  it('ignores terms with operators and respects negation', () => {
    expect(valuesOf('name:~foo -name:bar', F, 'name')).toEqual([]);
    expect(valuesOf('name:~foo -name:bar', F, 'name', true)).toEqual(['bar']);
  });

  it('returns the typed single value of a qualifier, operator included', () => {
    expect(rawValueOf('created:>@today-7d x', F, 'created')).toBe('>@today-7d');
    expect(rawValueOf('severity:high,low', F, 'severity')).toBeUndefined();
  });
});

describe('setQualifierValue', () => {
  it('appends a new term', () => {
    expect(setQualifierValue('host:a.com', F, 'severity', 'high')).toBe('host:a.com severity:high');
  });

  it('replaces in place and keeps other terms, relative dates and text untouched', () => {
    expect(setQualifierValue('severity:low created:>@today-7d foo', F, 'severity', ['high', 'critical'])).toBe(
      'severity:high,critical created:>@today-7d foo',
    );
  });

  it('removes the qualifier (every term of that sign) when the value is undefined or empty', () => {
    expect(setQualifierValue('severity:low host:a severity:high', F, 'severity', undefined)).toBe('host:a');
    expect(setQualifierValue('severity:low', F, 'severity', [])).toBe('');
  });

  it('keeps the other sign of the same field', () => {
    expect(setQualifierValue('-severity:low severity:high', F, 'severity', 'critical')).toBe('-severity:low severity:critical');
    expect(setQualifierValue('-severity:low severity:high', F, 'severity', 'critical', true)).toBe('-severity:critical severity:high');
  });

  it('writes query syntax verbatim and quotes values that contain spaces', () => {
    expect(setQualifierValue('', F, 'created', '2024-01-01..2024-02-01')).toBe('created:2024-01-01..2024-02-01');
    expect(setQualifierValue('', F, 'discovered-by', 'ai agent')).toBe('discovered-by:"ai agent"');
  });

  it('produces queries that normalise cleanly', () => {
    const q = setQualifierValue('sev:high', F, 'status', ['open']);
    expect(normalizeQuery(q, F, new Date(0))).toBe('severity:high status:open');
  });
});

describe('toggleQualifierValue', () => {
  it('adds a value to the existing term and removes it again', () => {
    const added = toggleQualifierValue('severity:high host:a', F, 'severity', 'critical');
    expect(added).toBe('severity:high,critical host:a');
    expect(toggleQualifierValue(added, F, 'severity', 'high')).toBe('severity:critical host:a');
  });

  it('drops the term when the last value goes', () => {
    expect(toggleQualifierValue('severity:high host:a', F, 'severity', 'high')).toBe('host:a');
  });

  it('matches values case-insensitively', () => {
    expect(toggleQualifierValue('severity:High', F, 'severity', 'high')).toBe('');
    expect(toggleQualifierValue('severity:High', F, 'severity', 'low')).toBe('severity:High,low');
  });

  it('edits only the first plain term when the qualifier repeats, so an AND never turns into an OR', () => {
    expect(toggleQualifierValue('severity:high severity:low', F, 'severity', 'info')).toBe('severity:high,info severity:low');
    expect(toggleQualifierValue('severity:high severity:low', F, 'severity', 'high')).toBe('severity:low');
    expect(toggleQualifierValue('severity:high severity:low', F, 'severity', 'low')).toBe('severity:high,low severity:low');
    expect(toggleQualifierValue('host:a severity:high severity:low', F, 'severity', 'critical')).toBe('host:a severity:high,critical severity:low');
  });

  it('leaves terms with operators alone and keeps the typed alias', () => {
    expect(toggleQualifierValue('name:~foo name:bar', F, 'name', 'baz')).toBe('name:~foo name:bar,baz');
    expect(toggleQualifierValue('sev:high', F, 'severity', 'low')).toBe('sev:high,low');
  });

  it('works for negated values and quotes what needs quoting', () => {
    expect(toggleQualifierValue('', F, 'discovered-by', 'ai agent', true)).toBe('-discovered-by:"ai agent"');
  });

  it('keeps is: flags as separate terms', () => {
    const on = toggleQualifierValue('status:open', F, 'is', 'new');
    expect(on).toBe('status:open is:new');
    expect(toggleQualifierValue(on, F, 'is', 'overdue')).toBe('status:open is:new is:overdue');
    expect(toggleQualifierValue('is:new is:overdue', F, 'is', 'new')).toBe('is:overdue');
  });

  it('toggles has: names in one list', () => {
    expect(toggleQualifierValue('has:tag', F, 'has', 'cve')).toBe('has:tag,cve');
  });
});

describe('removeTermAt', () => {
  it('removes one term', () => {
    expect(removeTermAt('a status:open b', F, 1)).toBe('a b');
  });
});

describe('toggleQualifierValue across signs', () => {
  it('adding a value takes it out of the negated term, so the query never contradicts itself', () => {
    expect(toggleQualifierValue('-status:closed', F, 'status', 'closed')).toBe('status:closed');
    expect(toggleQualifierValue('-status:closed,fixed host:a', F, 'status', 'closed')).toBe('-status:fixed host:a status:closed');
    expect(toggleQualifierValue('status:open -status:closed', F, 'status', 'closed')).toBe('status:open,closed');
  });

  it('does the same the other way round for a negated pick', () => {
    expect(toggleQualifierValue('status:open', F, 'status', 'open', true)).toBe('-status:open');
    expect(toggleQualifierValue('status:open,fixed', F, 'status', 'open', true)).toBe('status:fixed -status:open');
  });

  it('removing a value only touches its own sign', () => {
    expect(toggleQualifierValue('status:open -status:closed', F, 'status', 'open')).toBe('-status:closed');
    expect(toggleQualifierValue('status:open -status:closed', F, 'status', 'closed', true)).toBe('status:open');
  });

  it('a value that is already in both terms is left in the sign that was asked for', () => {
    // Removing the positive one (toggle) keeps the negated term as typed.
    expect(toggleQualifierValue('status:closed -status:closed', F, 'status', 'closed')).toBe('-status:closed');
  });
});

describe('clearQualifier', () => {
  it('removes the terms of both signs and keeps everything else', () => {
    expect(clearQualifier('status:open -status:closed host:a status:fixed', F, 'status')).toBe('host:a');
    expect(clearQualifier('-created:@today host:a', F, 'created')).toBe('host:a');
  });

  it('follows aliases and leaves an absent qualifier alone', () => {
    expect(clearQualifier('sev:high -severity:low x', F, 'severity')).toBe('x');
    expect(clearQualifier('host:a', F, 'severity')).toBe('host:a');
  });
});
