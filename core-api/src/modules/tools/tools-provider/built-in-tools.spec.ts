import { builtInTools } from './built-in-tools';

describe('builtInTools', () => {
  // subfinder, httpx and naabu ship as preinstalled connectors; the worker no
  // longer carries their binaries, so only host-side tools stay here.
  it('declares only the screenshot tool', () => {
    expect(builtInTools.map((tool) => tool.name)).toEqual(['screenshot']);
  });
});
