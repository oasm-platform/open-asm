import type { AxiosError } from 'axios';

/** Protocols whose proxy credentials (and traffic) cross the network in clear. */
export function isCleartextProtocol(protocol: string): boolean {
  return protocol === 'http' || protocol === 'socks5';
}

/** The server's (already translated) message, or the fallback. */
export function apiMessage(error: unknown, fallback: string): string {
  const message = (error as AxiosError<{ message?: string | string[] }>)
    ?.response?.data?.message;
  if (Array.isArray(message)) return message.join(', ');
  return message || fallback;
}
