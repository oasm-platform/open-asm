import { EventEmitter } from 'node:events';
import { registerGracefulShutdown } from './graceful-shutdown';

describe('registerGracefulShutdown', () => {
  const setup = (overrides: { drain?: () => Promise<void>; close?: () => Promise<void> } = {}) => {
    const events = new EventEmitter();
    const order: string[] = [];
    const exit = jest.fn();
    const drain = jest.fn(
      overrides.drain ?? (() => Promise.resolve().then(() => void order.push('drain'))),
    );
    const close = jest.fn(
      overrides.close ?? (() => Promise.resolve().then(() => void order.push('close'))),
    );
    registerGracefulShutdown({ close }, { drain }, { signals: events, exit });
    return { events, order, exit, drain, close };
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('drains the runs first, then closes the app, then exits cleanly', async () => {
    const { events, order, exit } = setup();

    events.emit('SIGTERM');
    await settle();

    expect(order).toEqual(['drain', 'close']);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('handles SIGINT the same way', async () => {
    const { events, close } = setup();
    events.emit('SIGINT');
    await settle();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('runs the shutdown once, however many signals arrive', async () => {
    const { events, drain, close } = setup();

    events.emit('SIGTERM');
    events.emit('SIGTERM');
    events.emit('SIGINT');
    await settle();

    expect(drain).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('forces the exit on a second signal while the drain is still running', async () => {
    const { events, exit } = setup({ drain: () => new Promise(() => undefined) });

    events.emit('SIGTERM');
    await settle();
    expect(exit).not.toHaveBeenCalled();

    events.emit('SIGTERM');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('still closes the app when the drain fails, and exits non-zero', async () => {
    const { events, close, exit } = setup({
      drain: () => Promise.reject(new Error('boom')),
    });

    events.emit('SIGTERM');
    await settle();

    expect(close).toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('exits non-zero when closing the app fails', async () => {
    const { events, exit } = setup({ close: () => Promise.reject(new Error('boom')) });

    events.emit('SIGTERM');
    await settle();

    expect(exit).toHaveBeenCalledWith(1);
  });
});
