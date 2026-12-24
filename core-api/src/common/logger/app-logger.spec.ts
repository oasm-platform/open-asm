import { AppLogger } from './app-logger';

describe('AppLogger', () => {
  let output: string;
  let logger: AppLogger;

  beforeEach(() => {
    output = '';
    const capture = (chunk: unknown): boolean => {
      output += String(chunk);
      return true;
    };
    jest.spyOn(process.stdout, 'write').mockImplementation(capture);
    jest.spyOn(process.stderr, 'write').mockImplementation(capture);
    logger = new AppLogger({ logLevels: ['log', 'error', 'warn', 'verbose'] });
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([
    'NestFactory',
    'InstanceLoader',
    'RoutesResolver',
    'RouterExplorer',
    'NestApplication',
    'NestMicroservice',
    'WebSocketsController',
  ])('hides the startup chatter of %s', (context) => {
    logger.log('message', context);
    logger.verbose('message', context);

    expect(output).toBe('');
  });

  it('keeps what the application logs itself', () => {
    logger.log('Loaded 7744 technologies', 'TechnologyService');

    expect(output).toContain('Loaded 7744 technologies');
  });

  it('keeps warnings and errors of the framework', () => {
    logger.warn('a warning', 'InstanceLoader');
    logger.error('a failure', undefined, 'RouterExplorer');

    expect(output).toContain('a warning');
    expect(output).toContain('a failure');
  });
});
