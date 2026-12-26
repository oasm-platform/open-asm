import { APP_INTERCEPTOR } from '@nestjs/core';
import { BullMQName } from '@/common/enums/enum';
import { EventBusGroup } from '@/modules/event-bridge/enums/event-bridge.enums';
import { EventConsumersService } from './consuming/event-consumers.service';
import { EVENT_LANE_METADATA } from './consuming/event-lane.decorator';
import { EventBridgeModule, SINKS } from './event-bridge.module';
import { EventBridgeService } from './publishing/event-bridge.service';
import { EventPublishInterceptor } from './publishing/event-publish.interceptor';
import { SUBSCRIPTIONS } from './routing/subscriptions';
import { AuditSink } from './sinks/audit/audit.sink';
import { IntegrationsSink } from '../integrations/event-lane/integrations.sink';
import { IssuesSink } from '../issues/event-lane/issues.sink';
import { NotificationConfigService } from './sinks/notifications/notification-config.service';
import { NotificationsSink } from './sinks/notifications/notifications.sink';
import { ProjectionSink } from './sinks/projection/projection.sink';
import { ProjectsSink } from '../projects/event-lane/projects.sink';

/**
 * Guards the one wiring mistake that is invisible everywhere else: a lane
 * declared in `SUBSCRIPTIONS` and the enum, but whose sink never reaches the
 * consumer runtime.
 *
 * Such a bug passes every unit test — each sink spec builds its own consumer —
 * and then the lane simply never consumes in production, with no error
 * anywhere. Reading the module's own metadata catches it, and unlike compiling
 * the module it does not drag in `IntegrationsModule`'s entire repository graph
 * just to assert a provider list.
 *
 * Run: task api:test:one SPEC=src/modules/event-bridge/event-bridge.module.boot.spec.ts
 */
describe('EventBridgeModule wiring', () => {
  const providers = (): unknown[] =>
    (Reflect.getMetadata('providers', EventBridgeModule) ?? []) as unknown[];

  const exports = (): unknown[] =>
    (Reflect.getMetadata('exports', EventBridgeModule) ?? []) as unknown[];

  const allSinks = [
    AuditSink,
    ProjectionSink,
    NotificationsSink,
    IntegrationsSink,
    ProjectsSink,
    IssuesSink,
  ];

  it('registers its own lanes and the consumer runtime', () => {
    for (const sink of SINKS) {
      expect(providers()).toContain(sink);
    }
    expect(providers()).toContain(EventConsumersService);
  });

  it('imports no domain module: the domain lanes register themselves', () => {
    const imported = ((Reflect.getMetadata('imports', EventBridgeModule) ?? []) as Array<{ name?: string }>)
      .map((m) => m?.name ?? '');
    expect(imported).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^(Integrations|Projects|Issues)Module$/)]),
    );
  });

  it('marks every lane for discovery', () => {
    // An unmarked sink would never be found, and boot would fail on its group
    for (const sink of allSinks) {
      expect(Reflect.getMetadata(EVENT_LANE_METADATA, sink)).toBe(true);
    }
  });

  it('runs exactly one sink per declared lane', () => {
    // Derived from the enum: adding a lane without a sink (or a sink without a
    // subscription) fails here instead of in production. Dependencies are
    // never touched by the getters read here, so dummies suffice.
    const dummy = {} as never;
    const groups = [
      new AuditSink(dummy),
      new ProjectionSink(),
      new NotificationsSink(dummy, dummy, dummy, dummy, dummy),
      new IntegrationsSink(dummy, dummy, dummy),
      new ProjectsSink(dummy, dummy, dummy),
      new IssuesSink(dummy, dummy),
    ].map((sink) => sink.group);

    expect(groups.sort()).toEqual(Object.values(EventBusGroup).sort());
    expect(Object.keys(SUBSCRIPTIONS).sort()).toEqual(
      Object.values(EventBusGroup).sort(),
    );
  });

  it('exports the bridge, the catalog token and the direct notification path', () => {
    expect(exports()).toContain(EventBridgeService);
    expect(exports()).toContain(NotificationsSink);
  });

  it('provides and exports the notification config reader', () => {
    expect(providers()).toContain(NotificationConfigService);
    expect(exports()).toContain(NotificationConfigService);
  });

  it('registers the publish interceptor as the only global enhancer', () => {
    const enhancers = providers().filter(
      (provider) =>
        typeof provider === 'object' &&
        provider !== null &&
        (provider as { provide?: unknown }).provide === APP_INTERCEPTOR,
    );
    expect(enhancers).toHaveLength(1);
    expect((enhancers[0] as { useClass: unknown }).useClass).toBe(
      EventPublishInterceptor,
    );
  });

  it('registers no email lane, because there is no transport to send through', () => {
    // A group with no provider behind it either never consumes or drops every
    // event it claims; both are worse than the lane not existing.
    const emailProviders = providers().filter((provider) =>
      String(
        typeof provider === 'object' && provider !== null && 'provide' in provider
          ? (provider).provide
          : provider,
      )
        .toLowerCase()
        .includes('email'),
    );
    expect(emailProviders).toEqual([]);
  });

  it('does not register the removed BullMQ notification queue', () => {
    // Workspace notifications moved onto a consumer group; leaving the queue
    // would be a second producer path writing the same rows.
    expect(BullMQName).not.toHaveProperty('NOTIFICATION');
  });
});
