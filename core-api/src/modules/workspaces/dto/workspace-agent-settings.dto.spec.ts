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
  });

  // The exploration engine is always on in Agent mode: no switch to send
  it('no longer knows an exploration engine switch', async () => {
    const strict = (body: object) =>
      validate(plainToInstance(UpdateWorkspaceAgentSettingsDto, body), {
        whitelist: true,
        forbidNonWhitelisted: true,
      });
    expect(await strict({ explorationEngine: true })).not.toHaveLength(0);
    expect(await strict({ httpLogTlsIntercept: true })).toHaveLength(0);
  });
});
