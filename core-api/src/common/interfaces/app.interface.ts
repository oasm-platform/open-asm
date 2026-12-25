import type { Job } from '@/modules/jobs-registry/entities/job.entity';
import type { WorkspaceMembers } from '@/modules/workspaces/entities/workspace-members.entity';
import { IsString } from 'class-validator';
import type { NodeRequest } from '@nestjs/platform-node';
import type { DataSource } from 'typeorm';
import type { Role } from '../enums/enum';
import type { ApiKeyPrincipal } from './api-key-principal.interface';

export interface UserContextPayload {
  expiresAt: string;
  token: string;
  createdAt: Date;
  updatedAt: Date;
  ipAddress: string;
  userAgent: string;
  userId: string;
  id: string;
}

export interface UserContextPayload {
  name: string;
  email: string;
  emailVerified: boolean;
  image: string;
  createdAt: Date;
  updatedAt: Date;
  role: Role;
  id: string;
}

export interface ResultHandler {
  dataSource: DataSource;
  result: string;
  job: Job;
}

export interface RequestWithMetadata extends NodeRequest {
  /** Correlation id assigned by requestIdMiddleware (X-Request-Id round-trip). */
  requestId: string;
  session: {
    token: string;
    expiresAt: Date;
    id: string;
    createdAt: Date;
    updatedAt: Date;
    userId: string;
    ipAddress?: string | null | undefined;
    userAgent?: string | null | undefined;
    impersonatedBy?: string | null | undefined;
  };
  user: {
    id: string;
    email: string;
    emailVerified: boolean;
    createdAt: Date;
    updatedAt: Date;
    name: string;
    image?: string | null | undefined;
    role: Role;
  };
  workspaceId: string;
  /** Set by AuthGuard when the request authenticated with an API key instead of a session. */
  apiKey?: ApiKeyPrincipal;
  /** Membership row resolved by WorkspacePermissionGuard (or undefined when not run). */
  membership?: WorkspaceMembers;
  /** Union of permission keys from the member's permission groups (or undefined when not run). */
  permissions?: string[];
}

export interface Technology {
  name: string;
  description: string;
  iconUrl: string;
  categoryNames: string[];
  website: string;
}

export class ScreenshotPayload {
  @IsString()
  url: string;
  @IsString()
  screenshot: string;
}
