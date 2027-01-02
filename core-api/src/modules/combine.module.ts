import { Module } from '@nestjs/common';
import { eeRegistration } from '../ee-registration';
import { AdminModule } from './admin/admin.module';
import { ApiKeysModule } from './apikeys/apikeys.module';
import { PlatformDocsModule } from './platform-docs/platform-docs.module';
import { ProjectsModule } from './projects/projects.module';
import { AssetsModule } from './assets/assets.module';
import { AuthModule } from './auth/auth.module';
import { CommentsModule } from './comments/comments.module';
import { ConnectorsModule } from './connectors/connectors.module';
import { CveIntelligenceModule } from './cve-intelligence/cve-intelligence.module';
import { CveMatchingModule } from './cve-matching/cve-matching.module';
import { DataAdapterModule } from './data-adapter/data-adapter.module';
import { EventsModule } from './events/events.module';
import { InternalNetworksModule } from './internal-networks/internal-networks.module';
import { IpGeolocationModule } from './ip-geolocation/ip-geolocation.module';
import { IssuesModule } from './issues/issues.module';
import { JobsRegistryModule } from './jobs-registry/jobs-registry.module';
import { MailModule } from './mail/mail.module';
import { ProvidersModule } from './providers/providers.module';
import { RootModule } from './root/root.module';
import { SearchModule } from './search/search.module';
import { StatisticModule } from './statistic/statistic.module';
import { TargetsModule } from './targets/targets.module';
import { TechnologyModule } from './technology/technology.module';
import { TemplatesModule } from './templates/templates.module';
import { ToolsModule } from './tools/tools.module';
import { UsersModule } from './users/users.module';
import { VulnerabilitiesModule } from './vulnerabilities/vulnerabilities.module';
import { IntegrationsModule } from './integrations/integrations.module';
import { NotificationSettingsModule } from './notification-settings/notification-settings.module';
import { WorkersModule } from './workers/workers.module';
import { WorkflowsModule } from './workflows/workflows.module';
import { WorkspacesModule } from './workspaces/workspaces.module';
import { WorkspaceProxiesModule } from './workspace-proxies/workspace-proxies.module';
import { AgentsModule } from './agents/agents.module';
import { AgentExplorationModule } from './agent-exploration/agent-exploration.module';
import { RemoteExecuteModule } from './remote-execute/remote-execute.module';
import { ReportsModule } from './reports/reports.module';
import { ArtifactsModule } from './artifacts/artifacts.module';
import { AttackSurfaceQueryModule } from './attack-surface-query/attack-surface-query.module';
import { WorkspaceCreditsModule } from './workspace-credits/workspace-credits.module';
import { WorkspacePlanModule } from './workspace-plan/workspace-plan.module';

@Module({
  imports: [
    AuthModule.forRoot({
      disableExceptionFilter: true,
      // CORS for every route, /api/auth included, is set once in
      // configure-app.ts from the same trusted origins
      disableTrustedOriginsCors: true,
    }),
    TargetsModule,
    WorkspacesModule,
    WorkspaceProxiesModule,
    UsersModule,
    RootModule,
    JobsRegistryModule,
    AssetsModule,
    TechnologyModule,
    WorkersModule,
    SearchModule,
    ToolsModule,
    VulnerabilitiesModule,
    DataAdapterModule,
    IpGeolocationModule,
    CveIntelligenceModule,
    CveMatchingModule,
    WorkflowsModule,
    StatisticModule,
    ApiKeysModule,
    PlatformDocsModule,
    ProvidersModule,
    TemplatesModule,
    ProjectsModule,
    IssuesModule,
    CommentsModule,
    AdminModule,
    MailModule,
    InternalNetworksModule,
    AgentsModule,
    AgentExplorationModule,
    RemoteExecuteModule,
    ReportsModule,
    ArtifactsModule,
    IntegrationsModule,
    NotificationSettingsModule,
    ConnectorsModule,
    EventsModule,
    AttackSurfaceQueryModule,
    WorkspaceCreditsModule.register(eeRegistration.workspaceCredits),
    WorkspacePlanModule.register(eeRegistration.workspacePlan),
    ...eeRegistration.modules,
  ],
})
export class CombineModule {}
