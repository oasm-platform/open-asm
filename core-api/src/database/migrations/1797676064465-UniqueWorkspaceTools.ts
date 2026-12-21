import { MigrationInterface, QueryRunner } from "typeorm";

export class UniqueWorkspaceTools1797676064465 implements MigrationInterface {
    name = 'UniqueWorkspaceTools1797676064465'

    public async up(queryRunner: QueryRunner): Promise<void> {
        // Install used to be check-then-insert, so duplicates may exist. Keep the
        // oldest row per (toolId, workspaceId), id as tie-break. No table has an
        // FK to workspace_tools.id, so nothing needs re-pointing.
        // CREATE UNIQUE INDEX (not CONCURRENTLY) blocks writes to workspace_tools
        // while it builds; the table is one row per installed tool per workspace.
        await queryRunner.query(`
            DELETE FROM "workspace_tools" wt
            USING (
                SELECT "id", ROW_NUMBER() OVER (
                    PARTITION BY "toolId", "workspaceId"
                    ORDER BY "createdAt" ASC, "id" ASC
                ) AS rn
                FROM "workspace_tools"
            ) ranked
            WHERE wt."id" = ranked."id" AND ranked.rn > 1
        `);
        await queryRunner.query(`DROP INDEX "public"."IDX_wt_toolId_workspaceId"`);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_wt_toolId_workspaceId" ON "workspace_tools" ("toolId", "workspaceId") `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        // Duplicate rows deleted by up() are not restored.
        await queryRunner.query(`DROP INDEX "public"."IDX_wt_toolId_workspaceId"`);
        await queryRunner.query(`CREATE INDEX "IDX_wt_toolId_workspaceId" ON "workspace_tools" ("toolId", "workspaceId") `);
    }

}
