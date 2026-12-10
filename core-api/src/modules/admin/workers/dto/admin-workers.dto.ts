import { GetManyWorkersDto } from '@/modules/workers/dto/workers.dto';
import { OmitType } from '@nestjs/swagger';

/**
 * Query of `GET /admin/workers`: the worker list filters without `scope`,
 * which the route pins to global (cloud) workers.
 */
export class GetManyAdminWorkersDto extends OmitType(GetManyWorkersDto, [
  'scope',
] as const) {}