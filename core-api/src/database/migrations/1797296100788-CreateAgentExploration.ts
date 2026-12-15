import { MigrationInterface, QueryRunner } from "typeorm";

export class CreateAgentExploration1797296100788 implements MigrationInterface {
    name = 'CreateAgentExploration1797296100788'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "agent_exploration_tasks" ("id" uuid NOT NULL, "conversationId" uuid NOT NULL, "workspaceId" uuid NOT NULL, "createdBy" character varying NOT NULL, "status" character varying(24) NOT NULL, "goalNodeId" uuid, "graphVersion" bigint NOT NULL DEFAULT '0', "endReason" text, "startedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "endedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "version" integer NOT NULL DEFAULT '1', CONSTRAINT "PK_41cb70a68a0f442423c84f3bd11" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_agent_exploration_tasks_conversation_started" ON "agent_exploration_tasks" ("conversationId", "startedAt") `);
        await queryRunner.query(`CREATE INDEX "IDX_agent_exploration_tasks_workspace_status" ON "agent_exploration_tasks" ("workspaceId", "status") `);
        await queryRunner.query(`CREATE UNIQUE INDEX "UQ_agent_exploration_tasks_running_conversation" ON "agent_exploration_tasks" ("conversationId") WHERE "status" = 'running'`);
        await queryRunner.query(`CREATE TABLE "agent_exploration_nodes" ("id" uuid NOT NULL, "taskId" uuid NOT NULL, "kind" character varying(12) NOT NULL, "title" character varying(500) NOT NULL, "summary" text NOT NULL DEFAULT '', "data" jsonb NOT NULL DEFAULT '{}', "actor" character varying(12) NOT NULL, "subagentId" uuid, "vulnerabilityId" uuid, "status" character varying(12), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_a087fe8fec5c1b08affc150d420" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_agent_exploration_nodes_vulnerability" ON "agent_exploration_nodes" ("vulnerabilityId") WHERE "vulnerabilityId" IS NOT NULL`);
        await queryRunner.query(`CREATE INDEX "IDX_agent_exploration_nodes_subagent" ON "agent_exploration_nodes" ("subagentId") WHERE "subagentId" IS NOT NULL`);
        await queryRunner.query(`CREATE INDEX "IDX_agent_exploration_nodes_task_kind_created" ON "agent_exploration_nodes" ("taskId", "kind", "createdAt") `);
        await queryRunner.query(`CREATE TABLE "agent_exploration_edges" ("taskId" uuid NOT NULL, "fromId" uuid NOT NULL, "toId" uuid NOT NULL, "kind" character varying(14) NOT NULL, CONSTRAINT "PK_a993419b199fc3efa80bdea4303" PRIMARY KEY ("fromId", "toId", "kind"))`);
        await queryRunner.query(`CREATE INDEX "IDX_agent_exploration_edges_task" ON "agent_exploration_edges" ("taskId") `);
        await queryRunner.query(`CREATE INDEX "IDX_agent_exploration_edges_to" ON "agent_exploration_edges" ("toId") `);
        await queryRunner.query(`CREATE TABLE "agent_exploration_anchors" ("nodeId" uuid NOT NULL, "assetId" uuid NOT NULL, "taskId" uuid NOT NULL, CONSTRAINT "PK_7ad5129f0b736e0a96cc7f1b811" PRIMARY KEY ("nodeId", "assetId"))`);
        await queryRunner.query(`CREATE INDEX "IDX_agent_exploration_anchors_task_asset" ON "agent_exploration_anchors" ("taskId", "assetId") `);
        await queryRunner.query(`CREATE INDEX "IDX_agent_exploration_anchors_asset" ON "agent_exploration_anchors" ("assetId") `);
        await queryRunner.query(`ALTER TABLE "agent_exploration_tasks" ADD CONSTRAINT "FK_c3e2d7e2d6c8c3aa8dcb7fc00b9" FOREIGN KEY ("conversationId") REFERENCES "agent_conversations"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "agent_exploration_nodes" ADD CONSTRAINT "FK_2d086e7073ce99ef4fa5bf41ab8" FOREIGN KEY ("taskId") REFERENCES "agent_exploration_tasks"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "agent_exploration_nodes" ADD CONSTRAINT "FK_ac4509e5b0a6d00aa6a5d2e4e81" FOREIGN KEY ("vulnerabilityId") REFERENCES "vulnerabilities"("id") ON DELETE SET NULL ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "agent_exploration_edges" ADD CONSTRAINT "FK_f38693bc235e2c7c26f54a802b0" FOREIGN KEY ("taskId") REFERENCES "agent_exploration_tasks"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "agent_exploration_edges" ADD CONSTRAINT "FK_69ef844480838ff367a1793b05d" FOREIGN KEY ("fromId") REFERENCES "agent_exploration_nodes"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "agent_exploration_edges" ADD CONSTRAINT "FK_8140fdbdd77edc779411fad5297" FOREIGN KEY ("toId") REFERENCES "agent_exploration_nodes"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "agent_exploration_anchors" ADD CONSTRAINT "FK_316f5d833390f6304c510f06982" FOREIGN KEY ("nodeId") REFERENCES "agent_exploration_nodes"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "agent_exploration_anchors" ADD CONSTRAINT "FK_ce81acee723e7af8cf8523e2c91" FOREIGN KEY ("assetId") REFERENCES "assets"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "agent_exploration_anchors" DROP CONSTRAINT "FK_ce81acee723e7af8cf8523e2c91"`);
        await queryRunner.query(`ALTER TABLE "agent_exploration_anchors" DROP CONSTRAINT "FK_316f5d833390f6304c510f06982"`);
        await queryRunner.query(`ALTER TABLE "agent_exploration_edges" DROP CONSTRAINT "FK_8140fdbdd77edc779411fad5297"`);
        await queryRunner.query(`ALTER TABLE "agent_exploration_edges" DROP CONSTRAINT "FK_69ef844480838ff367a1793b05d"`);
        await queryRunner.query(`ALTER TABLE "agent_exploration_edges" DROP CONSTRAINT "FK_f38693bc235e2c7c26f54a802b0"`);
        await queryRunner.query(`ALTER TABLE "agent_exploration_nodes" DROP CONSTRAINT "FK_ac4509e5b0a6d00aa6a5d2e4e81"`);
        await queryRunner.query(`ALTER TABLE "agent_exploration_nodes" DROP CONSTRAINT "FK_2d086e7073ce99ef4fa5bf41ab8"`);
        await queryRunner.query(`ALTER TABLE "agent_exploration_tasks" DROP CONSTRAINT "FK_c3e2d7e2d6c8c3aa8dcb7fc00b9"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_agent_exploration_anchors_asset"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_agent_exploration_anchors_task_asset"`);
        await queryRunner.query(`DROP TABLE "agent_exploration_anchors"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_agent_exploration_edges_to"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_agent_exploration_edges_task"`);
        await queryRunner.query(`DROP TABLE "agent_exploration_edges"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_agent_exploration_nodes_task_kind_created"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_agent_exploration_nodes_subagent"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_agent_exploration_nodes_vulnerability"`);
        await queryRunner.query(`DROP TABLE "agent_exploration_nodes"`);
        await queryRunner.query(`DROP INDEX "public"."UQ_agent_exploration_tasks_running_conversation"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_agent_exploration_tasks_workspace_status"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_agent_exploration_tasks_conversation_started"`);
        await queryRunner.query(`DROP TABLE "agent_exploration_tasks"`);
    }

}
