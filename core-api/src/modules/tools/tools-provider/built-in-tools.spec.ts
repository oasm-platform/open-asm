import { builtInTools } from './built-in-tools';

describe('builtInTools', () => {
  // subfinder, httpx, naabu and screenshot ship as preinstalled connectors;
  // the built-in path stays for a future host-side tool.
  it('declares no tool', () => {
    expect(builtInTools).toEqual([]);
  });
});
