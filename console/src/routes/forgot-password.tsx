import ForgotPassword from '@/pages/login/forgot-password';
import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';

export const Route = createFileRoute('/forgot-password')({
  validateSearch: z.object({ redirect: z.string().optional() }),
  component: ForgotPassword,
});
