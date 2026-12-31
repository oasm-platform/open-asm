import AuthLayout from '@/components/common/layout/auth-layout';
import { Button } from '@/components/ui/button';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { useT, type TFunction } from '@/lib/i18n-dictionary';
import { authClient } from '@/utils/authClient';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { zodResolver } from '@hookform/resolvers/zod';
import { Loader2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';

const makeFormSchema = (t: TFunction) =>
  z.object({ email: z.string().email(t('auth.errors.invalidEmail')) });
type Values = z.infer<ReturnType<typeof makeFormSchema>>;

export default function ForgotPassword() {
  const t = useT();
  const formSchema = useMemo(() => makeFormSchema(t), [t]);
  const { redirect } = useSearch({ strict: false });
  const navigate = useNavigate();
  const [sent, setSent] = useState(false);
  const [loading, setLoading] = useState(false);
  const form = useForm<Values>({
    resolver: zodResolver(formSchema),
    defaultValues: { email: '' },
  });
  const redirectTo = useMemo(() => {
    const url = new URL('/reset-password', window.location.origin);
    if (redirect) url.searchParams.set('redirect', redirect);
    return url.toString();
  }, [redirect]);

  async function submit({ email }: Values) {
    setLoading(true);
    const result = await authClient
      .requestPasswordReset({ email, redirectTo })
      .catch(() => null);
    setLoading(false);
    if (!result || result.error) {
      toast.error(
        result?.error?.message || t('auth.forgot.error'),
        { richColors: true },
      );
      return;
    }
    setSent(true);
  }

  return (
    <AuthLayout>
      <div className="flex w-full items-center justify-center bg-background px-6 py-12 lg:w-1/2">
        <div className="w-full max-w-sm space-y-6">
          <div className="space-y-2 text-center lg:text-left">
            <h1 className="text-2xl font-semibold">{t('auth.forgot.title')}</h1>
            <p className="text-sm text-muted-foreground">
              {t('auth.forgot.description')}
            </p>
          </div>
          {sent ? (
            <div className="space-y-4 text-sm text-muted-foreground">
              <p>{t('auth.forgot.sent')}</p>
              <Button
                type="button"
                className="w-full"
                onClick={() => void navigate({ to: '/login', search: { redirect } })}
              >
                {t('auth.forgot.back')}
              </Button>
            </div>
          ) : (
            <Form {...form}>
              <form onSubmit={form.handleSubmit(submit)} className="space-y-5">
                <FormField
                  control={form.control}
                  name="email"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t('auth.fields.email')}</FormLabel>
                      <FormControl>
                        <Input type="email" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <Button disabled={loading} type="submit" className="w-full">
                  {loading && <Loader2 className="animate-spin" />}
                  {t('auth.forgot.submit')}
                </Button>
              </form>
            </Form>
          )}
        </div>
      </div>
    </AuthLayout>
  );
}
