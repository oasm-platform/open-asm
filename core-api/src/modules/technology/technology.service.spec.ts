import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TechnologyDetailDTO } from './dto/technology-detail.dto';
import { TechnologyService } from './technology.service';

const COMMIT = '000cb0b7ab98e4ba5598286dc6bbfd3367a2564a';
const ICON_BASE = '/api/static/technologies';
const CATEGORIES = {
  '1': { name: 'CMS', groups: [3], priority: 1 },
  '2': { name: 'Blogs', groups: [3], priority: 2 },
};

describe('TechnologyService', () => {
  let directory: string;
  let fetchSpy: jest.SpyInstance;

  function write(file: string, value: unknown): void {
    const target = path.join(directory, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(value));
  }

  async function createService(catalogue = directory) {
    const service = new TechnologyService();
    const logger = { log: jest.fn(), error: jest.fn() };
    Object.assign(service, { catalogueDirectory: catalogue, logger });
    await service.onModuleInit();
    return { service, logger };
  }

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'catalogue-'));
    write('SOURCE.json', { repository: 'r', commit: COMMIT });
    write('categories.json', CATEGORIES);
    write('technologies/w.json', {
      WordPress: {
        cats: [1, 2, 99],
        description: 'A CMS.',
        icon: 'WordPress.svg',
        website: 'https://wordpress.org',
        pricing: ['freemium'],
        oss: true,
        saas: false,
        implies: ['PHP'],
        js: { wp: '' },
        headers: { 'X-Pingback': 'x' },
      },
      NoIcon: { website: 'https://example.com' },
    });
    write('technologies/_.json', { '1C': { icon: '1C (Bitrix) #2+.png' } });
    fetchSpy = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('describes a technology with its categories and a static icon URL', async () => {
    const { service } = await createService();

    const [result] = await service.enrichTechnologies(['WordPress']);

    expect(result).toEqual({
      name: 'WordPress',
      cats: [1, 2, 99],
      description: 'A CMS.',
      icon: 'WordPress.svg',
      website: 'https://wordpress.org',
      pricing: ['freemium'],
      oss: true,
      saas: false,
      implies: ['PHP'],
      categories: [CATEGORIES['1'], CATEGORIES['2']],
      categoryNames: ['CMS', 'Blogs'],
      iconUrl: `${ICON_BASE}/WordPress.svg?v=000cb0b7ab98`,
    });
  });

  it('keeps one result per input, ignoring the version suffix', async () => {
    const { service } = await createService();

    const results = await service.enrichTechnologies([
      'WordPress:6.5',
      'Missing',
      'WordPress',
    ]);

    expect(results.map((result) => result.name)).toEqual([
      'WordPress',
      undefined,
      'WordPress',
    ]);
    expect(results[1]).toEqual(new TechnologyDetailDTO());
  });

  it('reads the file of names starting with a digit and encodes the icon name', async () => {
    const { service } = await createService();

    const [result] = await service.enrichTechnologies(['1C']);

    expect(result.iconUrl).toBe(
      `${ICON_BASE}/1C%20(Bitrix)%20%232%2B.png?v=000cb0b7ab98`,
    );
  });

  it('returns an empty icon URL for a technology without icon', async () => {
    const { service } = await createService();

    const [result] = await service.enrichTechnologies(['NoIcon']);

    expect(result.iconUrl).toBe('');
    expect(result.categoryNames).toEqual([]);
  });

  it('does not treat object prototype keys as technologies or categories', async () => {
    const { service } = await createService();

    const results = await service.enrichTechnologies([
      '__proto__',
      'constructor',
    ]);

    expect(results).toEqual([
      new TechnologyDetailDTO(),
      new TechnologyDetailDTO(),
    ]);
  });

  it('returns an empty list for an empty input', async () => {
    const { service } = await createService();

    expect(await service.enrichTechnologies([])).toEqual([]);
  });

  it('logs and keeps booting when the catalogue is missing', async () => {
    const { service, logger } = await createService(
      path.join(directory, 'nowhere'),
    );

    expect(await service.enrichTechnologies(['WordPress'])).toEqual([
      new TechnologyDetailDTO(),
    ]);
    expect(logger.error).toHaveBeenCalled();
  });
});
