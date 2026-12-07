import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Workspace upstream proxies (`workspace_proxies`, credentials stored as
 * ciphertext) and `workers.upstreamProxyCapable`.
 *
 * The generator also emitted unrelated drift between the entities and the
 * database (constraints, indexes, defaults, and the not-yet-applied
 * AddWorkspaceBan columns); that is not part of this change and was removed.
 */
export class AddWorkspaceProxies1796646602802 implements MigrationInterface {
    name = 'AddWorkspaceProxies1796646602802'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TYPE "public"."workspace_proxies_protocol_enum" AS ENUM('http', 'https', 'socks5')`);
        await queryRunner.query(`CREATE TABLE "workspace_proxies" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "createdAt" TIMESTAMP NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP NOT NULL DEFAULT now(), "workspaceId" uuid NOT NULL, "name" text NOT NULL, "protocol" "public"."workspace_proxies_protocol_enum" NOT NULL, "host" text NOT NULL, "port" integer NOT NULL, "username" text, "password" text, "enabled" boolean NOT NULL DEFAULT false, "createdBy" uuid, CONSTRAINT "UQ_workspace_proxies_workspaceId_name" UNIQUE ("workspaceId", "name"), CONSTRAINT "PK_5a14e38848bd50eaf8529635521" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_workspace_proxies_workspaceId" ON "workspace_proxies" ("workspaceId") `);
        await queryRunner.query(`ALTER TABLE "workers" ADD "upstreamProxyCapable" boolean NOT NULL DEFAULT false`);
        await queryRunner.query(`ALTER TABLE "workspace_proxies" ADD CONSTRAINT "FK_eb54108389df884c7385e56270d" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "workspace_proxies" DROP CONSTRAINT "FK_eb54108389df884c7385e56270d"`);
        await queryRunner.query(`ALTER TABLE "workers" DROP COLUMN "upstreamProxyCapable"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_workspace_proxies_workspaceId"`);
        await queryRunner.query(`DROP TABLE "workspace_proxies"`);
        await queryRunner.query(`DROP TYPE "public"."workspace_proxies_protocol_enum"`);
    }

}
