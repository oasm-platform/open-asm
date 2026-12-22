import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddSsoProviders1797839327444 implements MigrationInterface {
  name = 'AddSsoProviders1797839327444';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."sso_provider_type" AS ENUM('entra', 'google', 'okta', 'keycloak', 'oidc')`,
    );
    await queryRunner.query(
      `CREATE TABLE "sso_providers" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "createdAt" TIMESTAMP NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP NOT NULL DEFAULT now(), "providerId" text NOT NULL, "name" text NOT NULL, "type" "public"."sso_provider_type" NOT NULL, "tenantId" text, "issuerUrl" text, "clientId" text NOT NULL, "clientSecret" text NOT NULL, "scopes" text array NOT NULL DEFAULT '{openid,profile,email}', "enabled" boolean NOT NULL DEFAULT true, "pkce" boolean NOT NULL DEFAULT true, "allowSignUp" boolean NOT NULL DEFAULT false, "allowAccountLinking" boolean NOT NULL DEFAULT false, "roleSync" boolean NOT NULL DEFAULT false, "roleClaim" text NOT NULL DEFAULT 'roles', "adminRoleValues" text array NOT NULL DEFAULT '{}', "allowedRoleValues" text array NOT NULL DEFAULT '{}', "metadata" jsonb NOT NULL DEFAULT '{}', CONSTRAINT "UQ_d50e62337c5dc70ff4cce24d27c" UNIQUE ("providerId"), CONSTRAINT "PK_348feeee9ed68f9161a2f5ffeb0" PRIMARY KEY ("id"))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "sso_providers"`);
    await queryRunner.query(`DROP TYPE "public"."sso_provider_type"`);
  }
}
