import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateWorkspaceAgentSettingsDto } from './workspace-agent-settings.dto';

const errorsFor = (body: object) =>
  validate(plainToInstance(UpdateWorkspaceAgentSettingsDto, body));

describe('UpdateWorkspaceAgentSettingsDto', () => {
  it('accepts a boolean or an omitted field', async () => {
    expect(await errorsFor({ httpLogTlsIntercept: true })).toHaveLength(0);
    expect(await errorsFor({})).toHaveLength(0);
  });

  // IsOptional also skips null, which would store null and audit it.
  it('rejects null', async () => {
    expect(await errorsFor({ httpLogTlsIntercept: null })).not.toHaveLength(0);
    expect(await errorsFor({ egressHeaders: null })).not.toHaveLength(0);
  });

  describe('egressHeaders', () => {
    const headers = (...h: object[]) => errorsFor({ egressHeaders: h });

    it('accepts valid headers and an empty list', async () => {
      expect(
        await headers(
          { name: 'X-Bug-Bounty', value: 'alice' },
          { name: 'User-Agent', value: 'scanner/1.0 (+https://example.com)' },
        ),
      ).toHaveLength(0);
      expect(await headers()).toHaveLength(0);
    });

    it.each([
      ['a name that is not an HTTP token', { name: 'Bad Name', value: 'v' }],
      ['an empty name', { name: '', value: 'v' }],
      ['Host, which would retarget the request', { name: 'host', value: 'x' }],
      ['a framing header', { name: 'Content-Length', value: '0' }],
      ['a framing header', { name: 'Transfer-Encoding', value: 'chunked' }],
      ['a hop-by-hop header', { name: 'Connection', value: 'close' }],
      ['a proxy header', { name: 'Proxy-Authorization', value: 'x' }],
      ['a value with a line break', { name: 'X-A', value: 'a\r\nInjected: 1' }],
      ['a too long value', { name: 'X-A', value: 'a'.repeat(1025) }],
      ['a too long name', { name: 'X-' + 'a'.repeat(127), value: 'v' }],
      ['a non-string value', { name: 'X-A', value: 1 }],
    ])('rejects %s', async (_, header) => {
      expect(await headers(header)).not.toHaveLength(0);
    });

    it('rejects a repeated name, whatever its case', async () => {
      expect(
        await headers({ name: 'X-A', value: '1' }, { name: 'x-a', value: '2' }),
      ).not.toHaveLength(0);
    });

    it('rejects more than 20 headers', async () => {
      const many = Array.from({ length: 21 }, (_, i) => ({
        name: `X-H${i}`,
        value: 'v',
      }));
      expect(await headers(...many)).not.toHaveLength(0);
    });
  });
});
