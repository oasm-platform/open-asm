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
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { zodResolver } from '@hookform/resolvers/zod';
import { Loader2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';

const makeFormSchema = (t: TFunction) =>
  z
    .object({
      password: z.string().min(8, t('auth.errors.passwordMin')),
      confirmPassword: z.string(),
    })
    .refine((value) => value.password === value.confirmPassword, {
      path: ['confirmPassword'],
      message: t('auth.errors.passwordMismatch'),
    });
type Values = z.infer<ReturnType<typeof makeFormSchema>>;

export default function ResetPassword() {
  const t = useT();
  const formSchema = useMemo(() => makeFormSchema(t), [t]);
  const { token, error, redirect } = useSearch({ strict: false });
  const navigate = useNavigate();
  const invalidLink = !token || Boolean(error);
  const [loading, setLoading] = useState(false);
  const form = useForm<Values>({
    resolver: zodResolver(formSchema),
    defaultValues: { password: '', confirmPassword: '' },
  });

  async function submit({ password }: Values) {
    if (!token) {
      toast.error(t('auth.reset.missingToken'));
      return;
    }
    setLoading(true);
    const result = await authClient
      .resetPassword({ newPassword: password, token })
      .catch(() => null);
    setLoading(false);
    if (!result || result.error) {
      toast.error(
        result?.error?.message || t('auth.reset.error'),
        { richColors: true },
      );
      return;
    }
    toast.success(t('auth.reset.success'));
    await navigate({ to: '/login', search: { redirect } });
  }

  return (
    <AuthLayout>
      <div className="flex w-full items-center justify-center bg-background px-6 py-12 lg:w-1/2">
        <div className="w-full max-w-sm space-y-6">
          <div className="space-y-2 text-center lg:text-left">
            <h1 className="text-2xl font-semibold">{t('auth.reset.title')}</h1>
            <p className="text-sm text-muted-foreground">
              {t('auth.reset.description')}
            </p>
          </div>
          {invalidLink ? (
            <div className="space-y-4 text-sm text-muted-foreground">
              <p>{t('auth.reset.missingToken')}</p>
              <Button asChild className="w-full">
                <Link to="/forgot-password" search={{ redirect }}>
                  {t('auth.forgot.title')}
                </Link>
              </Button>
            </div>
          ) : (
            <Form {...form}>
              <form onSubmit={form.handleSubmit(submit)} className="space-y-5">
                <FormField
                  control={form.control}
                  name="password"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t('auth.reset.newPassword')}</FormLabel>
                      <FormControl>
                        <Input type="password" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="confirmPassword"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t('auth.fields.confirmPassword')}</FormLabel>
                      <FormControl>
                        <Input type="password" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <Button disabled={loading} type="submit" className="w-full">
                  {loading && <Loader2 className="animate-spin" />}
                  {t('auth.reset.submit')}
                </Button>
              </form>
            </Form>
          )}
        </div>
      </div>
    </AuthLayout>
  );
}
