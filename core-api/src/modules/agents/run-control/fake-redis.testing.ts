import { LEASE_RELEASE_SCRIPT, LEASE_RENEW_SCRIPT } from './run-control';

/**
 * In-memory stand-in for the slice of Redis the agents module uses, shared by
 * several "instances" (one `connect()` each) so specs can play two API nodes
 * against the same data and the same pub/sub bus. Expiry follows `Date.now()`,
 * so jest fake timers drive TTLs.
 */
export class FakeRedisServer {
  private readonly data = new Map<
    string,
    { value: string; expiresAt: number | null }
  >();
  private readonly sets = new Map<string, Set<string>>();
  private readonly subscribers = new Map<
    string,
    Set<{ node: FakeRedisNode; callback: (ch: string, msg: string) => void }>
  >();
  /** Simulates the server being unreachable for every node */
  down = false;

  connect(): FakeRedisNode {
    return new FakeRedisNode(this);
  }

  guard(): void {
    if (this.down) throw new Error('ECONNREFUSED');
  }

  read(key: string): string | null {
    const entry = this.data.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      this.data.delete(key);
      return null;
    }
    return entry.value;
  }

  write(key: string, value: string, ttlMs: number | null): void {
    this.data.set(key, {
      value,
      expiresAt: ttlMs === null ? null : Date.now() + ttlMs,
    });
  }

  remove(key: string): boolean {
    this.sets.delete(key);
    return this.data.delete(key);
  }

  setOf(key: string): Set<string> {
    let set = this.sets.get(key);
    if (!set) {
      set = new Set();
      this.sets.set(key, set);
    }
    return set;
  }

  addSubscriber(
    channel: string,
    node: FakeRedisNode,
    callback: (ch: string, msg: string) => void,
  ): void {
    const set = this.subscribers.get(channel) ?? new Set();
    set.add({ node, callback });
    this.subscribers.set(channel, set);
  }

  removeSubscriber(
    channel: string,
    callback?: (ch: string, msg: string) => void,
  ): void {
    const set = this.subscribers.get(channel);
    if (!set) return;
    for (const entry of [...set]) {
      if (!callback || entry.callback === callback) set.delete(entry);
    }
  }

  /**
   * Like `RedisService.subscribe`, which hangs every callback on the
   * connection's 'message' event: once a node is subscribed to a channel, ALL
   * of its callbacks receive the message, whatever channel each registered
   * for. Callbacks must filter by channel themselves.
   */
  deliver(channel: string, message: string): number {
    const nodes = new Set<FakeRedisNode>();
    for (const entry of this.subscribers.get(channel) ?? []) {
      nodes.add(entry.node);
    }
    let delivered = 0;
    for (const node of nodes) {
      if (node.dropMessages) continue;
      delivered += 1;
      for (const callback of node.callbacks()) {
        // Asynchronous like a real socket
        void Promise.resolve().then(() => callback(channel, message));
      }
    }
    return delivered;
  }

  /** Every callback a node registered, across channels */
  callbacksOf(node: FakeRedisNode): Array<(ch: string, msg: string) => void> {
    const found = new Set<(ch: string, msg: string) => void>();
    for (const set of this.subscribers.values()) {
      for (const entry of set) {
        if (entry.node === node) found.add(entry.callback);
      }
    }
    return [...found];
  }
}

/** One API instance's connection: `cacheClient` plus the pub/sub helpers of `RedisService`. */
export class FakeRedisNode {
  /** Drop pub/sub messages addressed to this node (a lost message) */
  dropMessages = false;

  readonly cacheClient = {
    get: (key: string) => {
      this.server.guard();
      return Promise.resolve(this.server.read(key));
    },
    exists: (...keys: string[]) => {
      this.server.guard();
      return Promise.resolve(
        keys.filter((key) => this.server.read(key) !== null).length,
      );
    },
    set: (key: string, value: string, ...options: Array<string | number>) => {
      this.server.guard();
      let ttlMs: number | null = null;
      let nx = false;
      let returnOld = false;
      for (let i = 0; i < options.length; i += 1) {
        const option = String(options[i]).toUpperCase();
        if (option === 'PX') ttlMs = Number(options[++i]);
        else if (option === 'EX') ttlMs = Number(options[++i]) * 1000;
        else if (option === 'NX') nx = true;
        else if (option === 'GET') returnOld = true;
      }
      const old = this.server.read(key);
      if (nx && old !== null) return Promise.resolve(returnOld ? old : null);
      this.server.write(key, value, ttlMs);
      return Promise.resolve(returnOld ? old : 'OK');
    },
    del: (...keys: string[]) => {
      this.server.guard();
      return Promise.resolve(
        keys.filter((key) => this.server.remove(key)).length,
      );
    },
    sadd: (key: string, member: string) => {
      this.server.guard();
      this.server.setOf(key).add(member);
      return Promise.resolve(1);
    },
    sismember: (key: string, member: string) => {
      this.server.guard();
      return Promise.resolve(this.server.setOf(key).has(member) ? 1 : 0);
    },
    expire: () => Promise.resolve(1),
    /** MULTI/EXEC over the commands the agents module chains: run together at `exec()` */
    multi: () => {
      const queued: Array<() => Promise<unknown>> = [];
      const chain = {
        sadd: (key: string, member: string) => {
          queued.push(() => this.cacheClient.sadd(key, member));
          return chain;
        },
        expire: () => {
          queued.push(() => this.cacheClient.expire());
          return chain;
        },
        exec: async () => {
          this.server.guard();
          return Promise.all(
            queued.map((run) => run().then((result) => [null, result])),
          );
        },
      };
      return chain;
    },
    pexpire: (key: string, ttlMs: number) => {
      this.server.guard();
      const value = this.server.read(key);
      if (value === null) return Promise.resolve(0);
      this.server.write(key, value, ttlMs);
      return Promise.resolve(1);
    },
    eval: (script: string, _keys: number, key: string, ...args: unknown[]) => {
      this.server.guard();
      const current = this.server.read(key);
      if (script === LEASE_RELEASE_SCRIPT) {
        if (current === args[0]) return Promise.resolve(this.server.remove(key) ? 1 : 0);
        return Promise.resolve(0);
      }
      if (script === LEASE_RENEW_SCRIPT) {
        const [token, ttlMs] = args as [string, number];
        if (current === token) {
          this.server.write(key, token, Number(ttlMs));
          return Promise.resolve(1);
        }
        if (current === null) {
          this.server.write(key, token, Number(ttlMs));
          return Promise.resolve(2);
        }
        return Promise.resolve(0);
      }
      throw new Error('FakeRedisNode.eval: unknown script');
    },
  };

  constructor(private readonly server: FakeRedisServer) {}

  callbacks(): Array<(ch: string, msg: string) => void> {
    return this.server.callbacksOf(this);
  }

  publish(channel: string, message: string): Promise<number> {
    this.server.guard();
    return Promise.resolve(this.server.deliver(channel, message));
  }

  subscribe(
    channel: string,
    callback: (ch: string, msg: string) => void,
  ): Promise<void> {
    this.server.guard();
    this.server.addSubscriber(channel, this, callback);
    return Promise.resolve();
  }

  unsubscribe(
    channel: string,
    callback?: (ch: string, msg: string) => void,
  ): Promise<void> {
    this.server.removeSubscriber(channel, callback);
    return Promise.resolve();
  }
}
