import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { fromNow } from '@/lib/date-locale';
import { useT } from '@/lib/i18n-dictionary';
import type { GetWorkerResponseDto } from '@/services/apis/gen/queries';
import type { ReactNode } from 'react';

function Row({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-3">
      <div className="min-w-0">
        <p className="text-sm font-medium">{title}</p>
        {description && (
          <p className="text-sm text-muted-foreground">{description}</p>
        )}
      </div>
      {children}
    </div>
  );
}

/** The destructive action the viewer may take on the worker, if any. */
export interface WorkerDangerAction {
  title: string;
  description: string;
  action: ReactNode;
}

/**
 * Identity of a worker and the danger zone: disconnecting a workspace worker
 * on the workspace page, removing a global one on the admin page.
 */
export function WorkerSettingsTab({
  worker,
  danger,
}: {
  worker: GetWorkerResponseDto;
  danger?: WorkerDangerAction;
}) {
  const t = useT();

  return (
    <div className="flex max-w-3xl flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle>{t('workers.settings.details')}</CardTitle>
          <CardDescription>
            {t('workers.settings.detailsDescription')}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col divide-y">
          <Row title={t('workers.settings.id')}>
            <code className="text-sm text-muted-foreground">{worker.id}</code>
          </Row>
          <Row title={t('workers.settings.connectedAt')}>
            <span
              className="text-sm text-muted-foreground"
              title={worker.createdAt}
            >
              {fromNow(worker.createdAt)}
            </span>
          </Row>
          <Row title={t('workers.settings.lastSeen')}>
            <span
              className="text-sm text-muted-foreground"
              title={worker.lastSeenAt}
            >
              {fromNow(worker.lastSeenAt)}
            </span>
          </Row>
        </CardContent>
      </Card>

      {danger && (
        <Card className="border-destructive/40">
          <CardHeader>
            <CardTitle className="text-destructive">
              {t('workers.settings.dangerZone')}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <Row title={danger.title} description={danger.description}>
              {danger.action}
            </Row>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
