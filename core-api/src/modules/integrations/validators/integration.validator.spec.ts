import { maskSensitiveConfigFields, validateConfigOrThrow } from './integration.validator';

/**
 * Run: task api:test:one SPEC=src/modules/integrations/validators/integration.validator.spec.ts
 */
describe('retired notification switches in a stored config', () => {
  const config = {
    webhookUrl: 'https://hooks.slack.com/services/T00/B00/xxxx',
    ASSET_NEW_DETECT: false,
    WORKSPACE_CREATED: true,
  };

  it('still accepts a config saved while the type existed', () => {
    expect(() =>
      validateConfigOrThrow({
        appType: 'slack',
        category: 'NOTIFICATION',
        config,
      }),
    ).not.toThrow();
  });

  it('does not return the retired switch', () => {
    const returned = maskSensitiveConfigFields(config);
    expect(returned).not.toHaveProperty('WORKSPACE_CREATED');
    expect(returned).toHaveProperty('ASSET_NEW_DETECT', false);
  });

  it('keeps rejecting unknown keys', () => {
    expect(() =>
      validateConfigOrThrow({
        appType: 'slack',
        category: 'NOTIFICATION',
        config: { ...config, SOMETHING_ELSE: true },
      }),
    ).toThrow();
  });
});
