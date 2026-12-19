import { getMetadataArgsStorage } from 'typeorm';
import { Workspace } from './workspace.entity';

describe('Workspace entity', () => {
  it('has no API key relation or apiKeyId column (keys belong to members now)', () => {
    const storage = getMetadataArgsStorage();
    const relationNames = storage.relations
      .filter((relation) => relation.target === Workspace)
      .map((relation) => relation.propertyName);
    const joinColumns = storage.joinColumns
      .filter((column) => column.target === Workspace)
      .map((column) => column.name);

    expect(relationNames).not.toContain('apiKey');
    expect(joinColumns).not.toContain('apiKeyId');
  });
});
