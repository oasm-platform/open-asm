import ResetPassword from '@/pages/login/reset-password';
import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';

export const Route = createFileRoute('/reset-password')({
  validateSearch: z.object({
    token: z.string().optional(),
    redirect: z.string().optional(),
    error: z.string().optional(),
  }),
  component: ResetPassword,
});
