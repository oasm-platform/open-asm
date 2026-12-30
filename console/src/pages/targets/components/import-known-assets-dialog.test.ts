import { describe, expect, it } from 'vitest';
import { parseKnownAssetLines } from './import-known-assets-dialog';

describe('parseKnownAssetLines', () => {
  it('reads one hostname per line and skips blank lines', () => {
    expect(
      parseKnownAssetLines('app.example.com\n\n  api.example.com  \n'),
    ).toEqual([{ host: 'app.example.com' }, { host: 'api.example.com' }]);
  });

  it('reads an optional comma-separated known IP', () => {
    expect(
      parseKnownAssetLines('app.example.com, 203.0.113.10\napi.example.com'),
    ).toEqual([
      { host: 'app.example.com', ip: '203.0.113.10' },
      { host: 'api.example.com' },
    ]);
  });

  it('does not silently repair malformed comma input', () => {
    expect(parseKnownAssetLines('app.example.com,1.2.3.4,extra')).toEqual([
      { host: 'app.example.com', ip: '1.2.3.4,extra' },
    ]);
  });
});
