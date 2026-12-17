import { t } from '@/lib/i18n-dictionary';
import {
  useApiKeysControllerCreate,
  type CreateApiKeyDto,
  type CreateApiKeyResponseDto,
} from '@/services/apis/gen/queries';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { invalidateApiKeyQueries } from './api-key-utils';
import { apiMessage } from './proxy-utils';

/**
 * Issues a key and hands the response, which holds the plaintext token, to
 * `onCreated` only. The mutation is dropped from the cache as soon as it
 * settles (gcTime 0 plus reset), so the token lives in the caller's state and
 * nowhere else.
 */
export function useCreateApiKey(onCreated: (created: CreateApiKeyResponseDto) => void) {
  const queryClient = useQueryClient();
  const { mutate, reset, isPending } = useApiKeysControllerCreate({
    mutation: {
      gcTime: 0,
      onError: (error) =>
        toast.error(apiMessage(error, t('settings.apiKey.createFailed'))),
    },
  });

  const create = (data: CreateApiKeyDto) =>
    mutate(
      { data },
      {
        onSuccess: (created) => {
          onCreated(created);
          reset();
          void invalidateApiKeyQueries(queryClient);
        },
      },
    );

  return { create, isPending };
}
