import { MigrationInterface, QueryRunner } from "typeorm";

export class RebuildApiKeys1797418688076 implements MigrationInterface {
    name = 'RebuildApiKeys1797418688076'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "workspaces" DROP CONSTRAINT "FK_5e888e05b7e53345908325eb5c3"`);
        await queryRunner.query(`ALTER TABLE "tools" DROP CONSTRAINT "FK_704dcc1f011ae1e439c08168d29"`);
        await queryRunner.query(`ALTER TABLE "workspaces" DROP CONSTRAINT "REL_5e888e05b7e53345908325eb5c"`);
        await queryRunner.query(`ALTER TABLE "workspaces" DROP COLUMN "apiKeyId"`);
        await queryRunner.query(`ALTER TABLE "tools" DROP CONSTRAINT "REL_704dcc1f011ae1e439c08168d2"`);
        await queryRunner.query(`ALTER TABLE "tools" DROP COLUMN "apiKeyId"`);
        // Old keys are plaintext, unscoped and unreleased: drop them instead of migrating them.
        await queryRunner.query(`DELETE FROM "api_keys"`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP COLUMN "isRevoked"`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP CONSTRAINT "UQ_e42cf55faeafdcce01a82d24849"`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP COLUMN "key"`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP COLUMN "type"`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP COLUMN "ref"`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD "workspaceId" uuid NOT NULL`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD "memberId" uuid NOT NULL`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD "publicId" character varying(12) NOT NULL`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD "secretHash" character(64) NOT NULL`);
        // Last 3 characters of the secret, kept only so the key can be recognised in a list
        await queryRunner.query(`ALTER TABLE "api_keys" ADD "lastChars" character varying(3) NOT NULL`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD "scopes" text array NOT NULL`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD "expiresAt" TIMESTAMP`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD "lastUsedAt" TIMESTAMP`);
        // A key is disabled and enabled again, never revoked: revokedAt of the old table goes away
        await queryRunner.query(`ALTER TABLE "api_keys" DROP COLUMN "revokedAt"`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD "disabledAt" TIMESTAMP`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD "disabledById" uuid`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP COLUMN "name"`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD "name" character varying(100) NOT NULL`);
        await queryRunner.query(`CREATE UNIQUE INDEX "UQ_api_keys_publicId" ON "api_keys" ("publicId") `);
        await queryRunner.query(`CREATE INDEX "IDX_api_keys_workspace_member" ON "api_keys" ("workspaceId", "memberId") `);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD CONSTRAINT "FK_da0383f8ff714f82352b8f29bd8" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD CONSTRAINT "FK_5b3d2729dfb5a70b7172db636eb" FOREIGN KEY ("memberId") REFERENCES "workspace_members"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD CONSTRAINT "FK_74bf55caf87c78adb8b79b0c118" FOREIGN KEY ("disabledById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        // New keys cannot be converted back to the old shape.
        await queryRunner.query(`DELETE FROM "api_keys"`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP CONSTRAINT "FK_74bf55caf87c78adb8b79b0c118"`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP CONSTRAINT "FK_5b3d2729dfb5a70b7172db636eb"`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP CONSTRAINT "FK_da0383f8ff714f82352b8f29bd8"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_api_keys_workspace_member"`);
        await queryRunner.query(`DROP INDEX "public"."UQ_api_keys_publicId"`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP COLUMN "name"`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD "name" character varying NOT NULL`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP COLUMN "disabledById"`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP COLUMN "disabledAt"`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD "revokedAt" TIMESTAMP`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP COLUMN "lastUsedAt"`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP COLUMN "expiresAt"`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP COLUMN "scopes"`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP COLUMN "lastChars"`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP COLUMN "secretHash"`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP COLUMN "publicId"`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP COLUMN "memberId"`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP COLUMN "workspaceId"`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD "ref" character varying`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD "type" character varying NOT NULL`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD "key" character varying NOT NULL`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD CONSTRAINT "UQ_e42cf55faeafdcce01a82d24849" UNIQUE ("key")`);
        await queryRunner.query(`ALTER TABLE "api_keys" ADD "isRevoked" boolean NOT NULL DEFAULT false`);
        await queryRunner.query(`ALTER TABLE "tools" ADD "apiKeyId" uuid`);
        await queryRunner.query(`ALTER TABLE "tools" ADD CONSTRAINT "REL_704dcc1f011ae1e439c08168d2" UNIQUE ("apiKeyId")`);
        await queryRunner.query(`ALTER TABLE "workspaces" ADD "apiKeyId" uuid`);
        await queryRunner.query(`ALTER TABLE "workspaces" ADD CONSTRAINT "REL_5e888e05b7e53345908325eb5c" UNIQUE ("apiKeyId")`);
        await queryRunner.query(`ALTER TABLE "tools" ADD CONSTRAINT "FK_704dcc1f011ae1e439c08168d29" FOREIGN KEY ("apiKeyId") REFERENCES "api_keys"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "workspaces" ADD CONSTRAINT "FK_5e888e05b7e53345908325eb5c3" FOREIGN KEY ("apiKeyId") REFERENCES "api_keys"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`);
    }

}
