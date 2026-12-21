import { WorkerType } from '@/common/enums/enum';
import {
  canRouteUpstream,
  upstreamDispatchDenial,
} from './upstream-dispatch.policy';

const { BUILT_IN, PROVIDER } = WorkerType;
const capable = { type: BUILT_IN, upstreamProxyCapable: true, encryptionPublicKey: 'key' };
const connector = { isBuiltIn: false, toolName: 'nuclei', directEgress: false };

describe('canRouteUpstream', () => {
  it.each([
    ['a provider worker', { ...capable, type: PROVIDER }, false],
    ['a worker without a sealing key', { ...capable, encryptionPublicKey: null }, false],
    ['a worker without the capability', { ...capable, upstreamProxyCapable: false }, false],
    ['a capable built-in worker with a key', capable, true],
  ])('%s', (_case, worker, expected) => {
    expect(canRouteUpstream(worker)).toBe(expected);
  });
});

describe('upstreamDispatchDenial', () => {
  const incapable = { ...capable, upstreamProxyCapable: false };

  it.each([
    ['proxies off, incapable worker, built-in job', incapable, { ...connector, isBuiltIn: true }, false, null],
    ['proxies on, capable worker, proxied connector', capable, connector, true, null],
    [
      'proxies on, built-in job',
      capable,
      { isBuiltIn: true, toolName: 'host-probe', directEgress: false },
      true,
      'host-probe cannot run through upstream proxies, which are enabled in this workspace',
    ],
    // The Obscura screenshot connector goes through the egress proxy.
    [
      'proxies on, capable worker, screenshot connector',
      capable,
      { isBuiltIn: false, toolName: 'screenshot', directEgress: false },
      true,
      null,
    ],
    [
      'proxies on, direct-egress connector',
      capable,
      { isBuiltIn: false, toolName: 'nmap', directEgress: true },
      true,
      'nmap cannot run through upstream proxies, which are enabled in this workspace',
    ],
    [
      'proxies on, incapable worker, proxied connector',
      incapable,
      connector,
      true,
      'This workspace has upstream proxies enabled; no eligible worker',
    ],
  ])('%s', (_case, worker, job, proxiesEnabled, expected) => {
    expect(upstreamDispatchDenial(worker, job, proxiesEnabled)).toBe(expected);
  });
});
