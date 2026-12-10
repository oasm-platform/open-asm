import { useT } from '@/lib/i18n-dictionary';
import { BanLock } from '@/components/common/ban-lock';
import { ScanScheduleSelect } from '@/components/scan-schedule-select';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Sheet,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';
import type { Target } from '@/services/apis/gen/queries';
import {
  JobStatus,
  TargetType,
  UpdateTargetDtoScanSchedule,
  useTargetsControllerDeleteTarget,
  useTargetsControllerReScanTarget,
  useTargetsControllerUpdateTarget,
} from '@/services/apis/gen/queries';
import { useQueryClient } from '@tanstack/react-query';
import type { AxiosError } from 'axios';
import clsx from 'clsx';
import { Clock, GitFork, RefreshCw, Settings, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { toast } from 'sonner';

const SettingTarget = ({
  target,
  refetch,
}: {
  target: Target;
  refetch: () => void;
}) => {
  const t = useT();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [isSheetOpen, setIsSheetOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [frequency, setFrequency] = useState<UpdateTargetDtoScanSchedule>(
    target.scanSchedule || UpdateTargetDtoScanSchedule['0_0_*_*_0'],
  ); // Default to target's scan schedule or weekly if not set
  const [isRediscovering, setIsRediscovering] = useState(false);
  const isGitOrg = target.type === TargetType.GIT_ORG;
  const gitOrgSettings = (target.settings ?? {}) as {
    includeArchived?: boolean;
    includeForks?: boolean;
  };

  // Mutation hook to permanently delete a target
  const { mutate: deleteTarget } = useTargetsControllerDeleteTarget({
    mutation: {
      onSuccess: () => {
        toast.success(t('targets.settings.deleted'));
        queryClient.refetchQueries({
          queryKey: ['targets'],
        });
        setIsDeleting(false);
        window.history.back();
      },
      onError: (err) => {
        const axiosErr = err as AxiosError<{ message: string }>;
        toast.error(
          axiosErr.response?.data.message ?? t('targets.settings.deleteFailed'),
        );
        setIsDeleting(false);
      },
    },
  });

  // Mutation hook to rediscover/re-scan a target
  const { mutate: rediscoverTarget } = useTargetsControllerReScanTarget({
    mutation: {
      onSettled: () => setIsRediscovering(false),
      onError: () => setIsRediscovering(false),
      onSuccess: () => {
        refetch();
      },
    },
  });

  // Update target scan schedule
  const { mutate: updateTargetScanSchedule } = useTargetsControllerUpdateTarget(
    {
      mutation: {
        onSuccess: () => {
          toast.success(t('targets.settings.updated'));
          refetch();
        },
        onError: () => toast.error(t('targets.settings.scheduleUpdateFailed')),
      },
    },
  );

  // GIT_ORG filters; the API starts a repository sync to apply them.
  const updateGitOrgSetting = (
    key: 'includeArchived' | 'includeForks',
    value: boolean,
  ) =>
    updateTargetScanSchedule({
      id: target.id,
      data: { settings: { ...gitOrgSettings, [key]: value } },
    });

  return (
    <Sheet open={isSheetOpen} onOpenChange={setIsSheetOpen}>
      <SheetTrigger asChild>
        <Button
          variant="outline"
          size="icon"
          className="cursor-pointer h-8 w-8 rounded-full border-border/50 hover:border-border hover:bg-accent hover:text-accent-foreground"
        >
          <Settings className="h-4 w-4" />
        </Button>
      </SheetTrigger>
      <SheetContent className="flex flex-col w-full sm:max-w-md p-0 h-full">
        <SheetHeader>
          <SheetTitle className="font-bold text-lg">{target.value}</SheetTitle>
        </SheetHeader>

        <div className="flex flex-col h-full">
          <div className="flex-1 space-y-0.5 overflow-y-auto p-1">
            <div className={clsx('space-y-4')}>
              <div className="space-y-2">
                <div>
                  <div className="flex items-center gap-3 p-2">
                    <div className="p-2.5 rounded-lg bg-purple-100 dark:bg-purple-900/30">
                      <Clock className="h-4 w-4 text-purple-600 dark:text-purple-400" />
                    </div>
                    <div className="flex-1 flex items-center justify-between gap-2">
                      <label
                        htmlFor="scan-frequency"
                        className="text-sm font-medium"
                      >
                        {isGitOrg ? t('targets.settings.syncSchedule') : t('targets.settings.scanSchedule')}
                      </label>
                      <ScanScheduleSelect
                        value={frequency}
                        onChange={(value: UpdateTargetDtoScanSchedule) => {
                          setFrequency(value);
                          updateTargetScanSchedule({
                            id: target.id,
                            data: {
                              scanSchedule: value,
                            },
                          });
                        }}
                      />
                    </div>
                  </div>
                </div>
              </div>

              {isGitOrg && (
                <div className="space-y-3 p-2">
                  <div className="flex items-center gap-3">
                    <div className="p-2.5 rounded-lg bg-purple-100 dark:bg-purple-900/30">
                      <GitFork className="h-4 w-4 text-purple-600 dark:text-purple-400" />
                    </div>
                    <p className="text-sm font-medium">{t('targets.settings.reposToScan')}</p>
                  </div>
                  <div className="flex items-center justify-between gap-2 pl-12">
                    <Label htmlFor="setting-include-archived" className="font-normal">
                      {t('targets.settings.archivedRepos')}
                    </Label>
                    <Switch
                      id="setting-include-archived"
                      checked={gitOrgSettings.includeArchived === true}
                      onCheckedChange={(checked) =>
                        updateGitOrgSetting('includeArchived', checked)
                      }
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2 pl-12">
                    <Label htmlFor="setting-include-forks" className="font-normal">
                      {t('targets.settings.forks')}
                    </Label>
                    <Switch
                      id="setting-include-forks"
                      checked={gitOrgSettings.includeForks === true}
                      onCheckedChange={(checked) =>
                        updateGitOrgSetting('includeForks', checked)
                      }
                    />
                  </div>
                </div>
              )}

              <div className="space-y-0.5">
                <div className="space-y-1">
                  <ConfirmDialog
                    title={isGitOrg ? t('targets.settings.syncReposTitle') : t('targets.settings.rediscoverTitle')}
                    description={
                      isGitOrg
                        ? t('targets.settings.syncReposDescription')
                        : t('targets.settings.rediscoverDescription')
                    }
                    onConfirm={() => {
                      setIsRediscovering(true);
                      rediscoverTarget(
                        {
                          id: target.id,
                        },
                        {
                          onError: (e) => {
                            const err = e as AxiosError<{ message: string }>;
                            toast.error(
                              err.response?.data.message ??
                                t('targets.settings.rediscoverFailed'),
                            );
                          },
                          onSuccess: () => {
                            toast.success(t('targets.settings.rediscovered'));
                            setIsRediscovering(false);
                          },
                        },
                      );
                      navigate({
                        to: '/targets/$id/$tab',
                        params: {
                          id: target.id,
                          tab: isGitOrg ? 'repositories' : 'assets',
                        },
                        search: isGitOrg
                          ? {}
                          : { animation: 'true', page: 1, pageSize: 100 },
                      });
                      setIsSheetOpen(false);
                    }}
                    trigger={
                      <BanLock wrapperClassName="w-full">
                      <Button
                        variant="ghost"
                        className="w-full justify-start h-12 text-left p-2"
                        disabled={target.status !== JobStatus.completed}
                      >
                        <div className="flex items-center gap-3">
                          <div className="p-2.5 rounded-lg bg-blue-100 dark:bg-blue-900/30">
                            <RefreshCw
                              className={`h-4 w-4 text-blue-600 dark:text-blue-400 ${isRediscovering ? 'animate-spin' : ''}`}
                            />
                          </div>
                          <div className="flex-1">
                            <p className="font-medium">
                              {isGitOrg ? t('targets.settings.syncReposButton') : t('targets.settings.rediscoverButton')}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              {target.status !== JobStatus.completed
                                ? t('targets.settings.processing')
                                : isGitOrg
                                  ? t('targets.settings.syncReposHint')
                                  : t('targets.settings.rediscoverHint')}
                            </p>
                          </div>
                          {target.status !== JobStatus.completed && (
                            <Clock className="h-4 w-4 text-muted-foreground" />
                          )}
                        </div>
                      </Button>
                      </BanLock>
                    }
                  />
                </div>
              </div>
            </div>
          </div>
        </div>

        <SheetFooter className="p-4 mt-auto">
          <div className="flex justify-center">
            <ConfirmDialog
              title={t('targets.settings.deleteTitle')}
              description={t('targets.settings.deleteDescription')}
              onConfirm={() => {
                setIsDeleting(true);
                deleteTarget({
                  id: target.id,
                });
              }}
              typeToConfirm={target.value}
              trigger={
                <Button
                  variant="outline"
                  className="w-fit text-red-500 hover:bg-red-50 hover:text-red-600"
                  disabled={isDeleting}
                >
                  {isDeleting ? (
                    <>
                      <RefreshCw className="mr-2 h-4 w-4 animate-spin text-red-500 hover:text-red-600" />
                      {t('targets.settings.deleting')}
                    </>
                  ) : (
                    <>
                      <Trash2 className="mr-2 h-4 w-4 text-red-500 hover:text-red-600" />
                      {t('targets.settings.deleteButton')}
                    </>
                  )}
                </Button>
              }
            />
          </div>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
};

export default SettingTarget;
