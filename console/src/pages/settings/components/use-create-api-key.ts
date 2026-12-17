import { t } from '@/lib/i18n-dictionary';
import {
  useApiKeysControllerCreate,
  type CreateApiKeyDto,
  type CreateApiKeyResponseDto,
} from '@/services/apis/gen/queries';
import { useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { toast } from 'sonner';
import { invalidateApiKeyQueries } from './api-key-utils';
import { apiMessage } from './proxy-utils';

/**
 * Issues a key and hands the response, which holds the plaintext token, to
 * `onCreated` only. The mutation is dropped from the cache as soon as it
 * settles (gcTime 0 plus reset), so the token lives in the caller's state and
 * nowhere else. The hand-off sits in the hook-level onSuccess because TanStack
 * skips per-call callbacks once the component has unmounted, and a key whose
 * one-time token is never shown would be lost for good.
 */
export function useCreateApiKey(onCreated: (created: CreateApiKeyResponseDto) => void) {
  const queryClient = useQueryClient();
  // Latest callback, so the mutation options below never run a stale closure.
  const onCreatedRef = useRef(onCreated);
  onCreatedRef.current = onCreated;
  const { mutate, reset, isPending } = useApiKeysControllerCreate({
    mutation: {
      gcTime: 0,
      onSuccess: (created) => {
        onCreatedRef.current(created);
        reset();
        void invalidateApiKeyQueries(queryClient);
      },
      onError: (error) =>
        toast.error(apiMessage(error, t('settings.apiKey.createFailed'))),
    },
  });

  const create = (data: CreateApiKeyDto) => mutate({ data });

  return { create, isPending };
}
