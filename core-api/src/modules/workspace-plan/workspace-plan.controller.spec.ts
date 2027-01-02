import { WorkspacePermissions } from '@/common/decorators/workspace-permissions.decorator';
import { WorkspacePermissionGuard } from '@/common/guards/workspace-permission.guard';
import {
  HttpStatus,
  NotFoundException,
  RequestMethod,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  GUARDS_METADATA,
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { WorkspacePlanController } from './workspace-plan.controller';
import type {
  WorkspacePlanPort,
  WorkspacePlanView,
} from './workspace-plan.port';

const WORKSPACE_ID = '0b9a4c3e-6f0a-4a0e-9d0c-1f2e3d4c5b6a';
const VIEW: WorkspacePlanView = {
  planCode: 'pro',
  status: 'confirmed',
  features: { pdfReport: true },
  limits: { monthlyCredits: 50_000 },
  periodAnchor: new Date('2027-01-15T14:30:00.000Z'),
  nextPlanCode: null,
  nextEffectiveAt: null,
  subscription: null,
  syncedAt: new Date('2027-01-15T14:30:01.000Z'),
};

const port = (enabled: boolean) => ({
  isEnabled: jest.fn(() => enabled),
  refresh: jest.fn<Promise<WorkspacePlanView>, [string]>(() =>
    Promise.resolve(VIEW),
  ),
});

const controllerWith = (plan: WorkspacePlanPort) =>
  new WorkspacePlanController(plan);

describe('WorkspacePlanController', () => {
  it('answers 404 while there are no plans, without refreshing', () => {
    const plan = port(false);

    expect(() => controllerWith(plan).refresh(WORKSPACE_ID)).toThrow(
      NotFoundException,
    );
    expect(plan.refresh).not.toHaveBeenCalled();
  });

  it('refreshes the plan of the workspace', async () => {
    const plan = port(true);

    await expect(controllerWith(plan).refresh(WORKSPACE_ID)).resolves.toBe(
      VIEW,
    );
    expect(plan.refresh).toHaveBeenCalledWith(WORKSPACE_ID);
  });

  it('is POST /workspace-plan/refresh for members with workspace.read', () => {
    const handler = WorkspacePlanController.prototype.refresh;

    expect(Reflect.getMetadata(PATH_METADATA, WorkspacePlanController)).toBe(
      'workspace-plan',
    );
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('refresh');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(
      RequestMethod.POST,
    );
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(
      HttpStatus.OK,
    );
    expect(new Reflector().get(WorkspacePermissions, handler)).toEqual([
      'workspace.read',
    ]);
    expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toContain(
      WorkspacePermissionGuard,
    );
  });
});
