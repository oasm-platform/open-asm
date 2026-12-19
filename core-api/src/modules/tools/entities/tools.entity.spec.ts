import { getMetadataArgsStorage } from 'typeorm';
import { Tool } from './tools.entity';

describe('Tool entity', () => {
  it('has no API key relation or apiKeyId column (keys no longer attach to tools)', () => {
    const storage = getMetadataArgsStorage();
    const relationNames = storage.relations
      .filter((relation) => relation.target === Tool)
      .map((relation) => relation.propertyName);
    const joinColumns = storage.joinColumns
      .filter((column) => column.target === Tool)
      .map((column) => column.name);

    expect(relationNames).not.toContain('apiKey');
    expect(joinColumns).not.toContain('apiKeyId');
  });
});
