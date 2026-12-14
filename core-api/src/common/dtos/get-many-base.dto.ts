import { IsSafeText } from '@/common/decorators/safe-text.decorator';
import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsArray,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from 'class-validator';

/**
 * `sortBy` becomes a bare SQL identifier in `ORDER BY <alias>.<sortBy>` —
 * TypeORM parameterises values, not column names. Every consumer therefore
 * MUST treat it as an identifier: either allow-list it against the entity's
 * columns, or rely on this pattern to guarantee it carries no SQL syntax.
 *
 * A single unquoted identifier is not enough to express an injection payload in
 * Postgres: CASE expressions and subqueries both require parentheses or
 * whitespace, both rejected here.
 */
export const SAFE_SORT_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Highest page a list serves: with the largest limit (100) the offset stays at 1,000,000. */
export const MAX_PAGE = 10_000;
export const MAX_LIMIT = 100;
export const DEFAULT_LIMIT = 10;

const clampInt = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
};

/**
 * LIMIT and OFFSET for a hand-written query that has to put them into the SQL
 * text: whatever `page`/`limit` hold (the DTO validates them, this is the
 * backstop for a caller that skipped it), the result is two safe integers.
 */
export function pageWindow(query: { page?: unknown; limit?: unknown }): { limit: number; offset: number } {
  const limit = clampInt(query.limit, 1, MAX_LIMIT, DEFAULT_LIMIT);
  const page = clampInt(query.page, 1, MAX_PAGE, 1);
  return { limit, offset: (page - 1) * limit };
}

/**
 * A query-string integer: digits only become a number, anything else (1e300,
 * 1.5, abc, an array) stays as it is so @IsInt answers 400. `Number()` alone
 * would turn '1e300' into a valid-looking page and '' into 0.
 */
const toInteger = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : value;

export class GetManyBaseResponseDto<T> {
  @ApiProperty({ isArray: true, type: () => Object })
  @IsArray()
  data: T[];
  @ApiProperty({ type: Number })
  total: number;
  @ApiProperty({ type: Number })
  page: number;
  @ApiProperty({ type: Number })
  limit: number;
  @ApiProperty({ type: Boolean })
  hasNextPage?: boolean;
  @ApiProperty({ type: Number })
  pageCount: number;
}

export enum SortOrder {
  ASC = 'ASC',
  DESC = 'DESC',
}

export class GetManyBaseQueryParams {
  @IsOptional()
  @ApiProperty({ required: false })
  @IsString()
  @IsSafeText()
  search?: string = '';

  @IsOptional()
  @ApiProperty({ required: false, example: 1 })
  @IsInt()
  @Transform(toInteger)
  @Min(1)
  @Max(MAX_PAGE)
  page: number = 1;

  @ApiProperty({ required: false, example: 10 })
  @Min(1)
  @Max(MAX_LIMIT)
  @IsInt()
  @Transform(toInteger)
  @IsOptional()
  limit: number = DEFAULT_LIMIT;

  @ApiProperty({ required: false, example: 'createdAt' })
  @IsOptional()
  @IsString()
  @Matches(SAFE_SORT_IDENTIFIER, {
    message: 'sortBy must be a plain column name',
  })
  sortBy: string = 'createdAt';

  @ApiProperty({ required: false, example: SortOrder.DESC })
  @IsOptional()
  @IsEnum(SortOrder)
  sortOrder?: SortOrder = SortOrder.ASC;
}
