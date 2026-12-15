import type { BadgeTone } from '@/components/ui/badge-tones';

/** Tone of a method or status chip: the shared badge palette, Postman's mapping */
export type Tone = BadgeTone;

/** Postman's colour for each HTTP method; CONNECT and the rest stay neutral */
export const METHOD_TONES: Record<string, Tone> = {
  GET: 'success',
  HEAD: 'success',
  POST: 'warning',
  PUT: 'info',
  PATCH: 'violet',
  DELETE: 'danger',
  OPTIONS: 'pink',
};

/** Shape of a method or status chip, over the shared Badge */
export const CHIP = 'px-1.5 font-semibold tracking-wide';
