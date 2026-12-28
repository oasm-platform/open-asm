import { MigrationInterface, QueryRunner } from "typeorm";

export class AddCveIntelligence1798152946155 implements MigrationInterface {
    name = 'AddCveIntelligence1798152946155'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "product_versions" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendor" character varying(128) NOT NULL, "product" character varying(128) NOT NULL, "targetSw" character varying(64) NOT NULL DEFAULT '*', "version" character varying(64) NOT NULL, "matcherVersion" smallint, "matchedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_product_versions_product_version" UNIQUE ("vendor", "product", "targetSw", "version"), CONSTRAINT "PK_dbd6ab6ae9343c6c6f2df5e76db" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE TABLE "vulnerability_version_matches" ("vulnerabilityId" uuid NOT NULL, "workspaceId" uuid NOT NULL, "assetServiceId" uuid, "productVersionId" uuid, "cveId" character varying(20) NOT NULL, "missedResponses" smallint NOT NULL DEFAULT '0', CONSTRAINT "PK_56da2eafbc79b8461d1445fb570" PRIMARY KEY ("vulnerabilityId"))`);
        await queryRunner.query(`CREATE INDEX "IDX_vulnerability_version_matches_productVersionId" ON "vulnerability_version_matches" ("productVersionId") `);
        await queryRunner.query(`CREATE INDEX "IDX_vulnerability_version_matches_assetServiceId" ON "vulnerability_version_matches" ("assetServiceId") `);
        await queryRunner.query(`CREATE TABLE "technology_cpe_mappings" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "createdAt" TIMESTAMP NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP NOT NULL DEFAULT now(), "technologyKey" character varying(128) NOT NULL, "vendor" character varying(128) NOT NULL, "product" character varying(128) NOT NULL, "targetSw" character varying(64) NOT NULL DEFAULT '*', "origin" character varying(16) NOT NULL, "enabled" boolean NOT NULL DEFAULT true, CONSTRAINT "UQ_technology_cpe_mappings_key_cpe" UNIQUE ("technologyKey", "vendor", "product", "targetSw"), CONSTRAINT "PK_e4cd9b8672d42c03c0f12449e61" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE TABLE "cves" ("cveId" character varying(20) NOT NULL, "state" character varying(16), "title" text, "description" text, "severity" character varying(16), "cvssScore" double precision, "cvssVersion" character varying(8), "cvssVector" text, "kevDateAdded" date, "kevDueDate" date, "kevRequiredAction" text, "kevRansomwareUse" character varying(16), "kevFirstSeenAt" TIMESTAMP WITH TIME ZONE, "publishedAt" TIMESTAMP WITH TIME ZONE, "sourceModifiedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_3054400af0b49e5af63df4831c4" PRIMARY KEY ("cveId"))`);
        await queryRunner.query(`CREATE TABLE "product_version_cves" ("productVersionId" uuid NOT NULL, "cveId" character varying(20) NOT NULL, "fixedIn" character varying(64), "matchQuality" character varying(16) NOT NULL, CONSTRAINT "PK_c4c2b03bb17a35ce6137da824f6" PRIMARY KEY ("productVersionId", "cveId"))`);
        await queryRunner.query(`CREATE INDEX "IDX_product_version_cves_cveId" ON "product_version_cves" ("cveId") `);
        await queryRunner.query(`CREATE TABLE "vulnerability_cves" ("vulnerabilityId" uuid NOT NULL, "cveId" character varying(20) NOT NULL, "workspaceId" uuid NOT NULL, CONSTRAINT "PK_b69c77c6aefb245942290f04a1e" PRIMARY KEY ("vulnerabilityId", "cveId"))`);
        await queryRunner.query(`CREATE INDEX "IDX_vulnerability_cves_cveId_workspaceId" ON "vulnerability_cves" ("cveId", "workspaceId") `);
        await queryRunner.query(`CREATE TABLE "cve_sync_states" ("provider" character varying(32) NOT NULL, "unit" character varying(32) NOT NULL, "etag" character varying(200), "contentHash" character varying(64), "parserVersion" smallint, "cursor" jsonb, "lastSuccessAt" TIMESTAMP WITH TIME ZONE, "leaseUntil" TIMESTAMP WITH TIME ZONE, "failureCount" integer NOT NULL DEFAULT '0', "lastError" character varying(32), CONSTRAINT "PK_ec2501faf102030b4034df1efca" PRIMARY KEY ("provider", "unit"))`);
        await queryRunner.query(`CREATE TABLE "cve_sync_runs" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "provider" character varying(32), "trigger" character varying(16) NOT NULL, "status" character varying(16) NOT NULL, "counts" jsonb NOT NULL DEFAULT '{}', "errorCode" character varying(32), "requestedBy" uuid, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "startedAt" TIMESTAMP WITH TIME ZONE, "finishedAt" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_f5076c93b2073d6207d2f82809b" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_cve_sync_runs_createdAt" ON "cve_sync_runs" ("createdAt") `);
        await queryRunner.query(`CREATE TABLE "cve_provider_settings" ("providerId" character varying(32) NOT NULL, "enabled" boolean NOT NULL, "priority" smallint NOT NULL, "credentialEncrypted" text, "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_c3cae31c467a973989487fab3c6" PRIMARY KEY ("providerId"))`);
        await queryRunner.query(`CREATE TABLE "cve_sources" ("cveId" character varying(20) NOT NULL, "provider" character varying(32) NOT NULL, "data" jsonb NOT NULL, "parserVersion" smallint NOT NULL, "sourceModifiedAt" TIMESTAMP WITH TIME ZONE, "fetchedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_1ba36db72ec2d221c02cb89590a" PRIMARY KEY ("cveId", "provider"))`);
        await queryRunner.query(`CREATE TABLE "cve_lookups" ("cveId" character varying(20) NOT NULL, "status" character varying(16) NOT NULL DEFAULT 'pending', "nextAttemptAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "failureCount" integer NOT NULL DEFAULT '0', "lastError" character varying(32), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_9db994bb64093a53308475b3616" PRIMARY KEY ("cveId"))`);
        await queryRunner.query(`CREATE INDEX "IDX_cve_lookups_nextAttemptAt" ON "cve_lookups" ("nextAttemptAt") `);
        await queryRunner.query(`CREATE TABLE "cve_epss" ("cveId" character varying(20) NOT NULL, "score" real NOT NULL, "percentile" real NOT NULL, "scoreDate" date NOT NULL, CONSTRAINT "PK_df1593551484af451f9c5648940" PRIMARY KEY ("cveId"))`);
        await queryRunner.query(`CREATE TABLE "cve_affected_products" ("id" bigint GENERATED ALWAYS AS IDENTITY NOT NULL, "cveId" character varying(20) NOT NULL, "provider" character varying(32) NOT NULL, "vendor" character varying(128) NOT NULL, "product" character varying(128) NOT NULL, "targetSw" character varying(64) NOT NULL DEFAULT '*', "versionStart" character varying(64), "startInclusive" boolean NOT NULL DEFAULT true, "versionEnd" character varying(64), "endInclusive" boolean NOT NULL DEFAULT false, "fixedIn" character varying(64), "versionScheme" character varying(16), "allVersions" boolean NOT NULL DEFAULT false, "conditional" boolean NOT NULL DEFAULT false, CONSTRAINT "PK_427bd3a40259fa3e69593af3168" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_cve_affected_products_vendor_product" ON "cve_affected_products" ("vendor", "product") `);
        await queryRunner.query(`CREATE INDEX "IDX_cve_affected_products_cveId" ON "cve_affected_products" ("cveId") `);
        await queryRunner.query(`ALTER TABLE "vulnerability_version_matches" ADD CONSTRAINT "FK_vulnerability_version_matches_product_version" FOREIGN KEY ("productVersionId") REFERENCES "product_versions"("id") ON DELETE SET NULL ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "product_version_cves" ADD CONSTRAINT "FK_product_version_cves_cve" FOREIGN KEY ("cveId") REFERENCES "cves"("cveId") ON DELETE CASCADE ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "product_version_cves" ADD CONSTRAINT "FK_product_version_cves_product_version" FOREIGN KEY ("productVersionId") REFERENCES "product_versions"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "cve_affected_products" ADD CONSTRAINT "FK_cve_affected_products_cve" FOREIGN KEY ("cveId") REFERENCES "cves"("cveId") ON DELETE CASCADE ON UPDATE NO ACTION`);

        // Hand-added, TypeORM cannot express triggers: every writer of findings
        // (scans, agents, API, merges) keeps vulnerability_cves current. The id
        // pattern is the one of cve-intelligence/domain/cve-id.ts.
        await queryRunner.query(`CREATE FUNCTION "vulnerability_cves_sync"() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              IF TG_OP = 'UPDATE' THEN
                IF NEW."cveId" IS NOT DISTINCT FROM OLD."cveId" THEN RETURN NULL; END IF;
                DELETE FROM "vulnerability_cves" vc
                 WHERE vc."vulnerabilityId" = NEW.id
                   AND NOT (vc."cveId" = ANY (SELECT upper(btrim(x)) FROM unnest(COALESCE(NEW."cveId", '{}')) x));
              END IF;
              IF NEW."cveId" IS NOT NULL THEN
                INSERT INTO "vulnerability_cves" ("vulnerabilityId", "cveId", "workspaceId")
                SELECT DISTINCT NEW.id, upper(btrim(x)), NEW."workspaceId"
                  FROM unnest(NEW."cveId") x
                 WHERE upper(btrim(x)) ~ '^CVE-[0-9]{4}-[0-9]{4,11}$'
                ON CONFLICT DO NOTHING;
              END IF;
              RETURN NULL;
            END $$`);
        await queryRunner.query(`CREATE TRIGGER "vulnerability_cves_sync" AFTER INSERT OR UPDATE OF "cveId" ON "vulnerabilities" FOR EACH ROW EXECUTE FUNCTION "vulnerability_cves_sync"()`);
        await queryRunner.query(`INSERT INTO "vulnerability_cves" ("vulnerabilityId", "cveId", "workspaceId")
            SELECT DISTINCT v.id, upper(btrim(x)), v."workspaceId"
              FROM "vulnerabilities" v, unnest(v."cveId") x
             WHERE upper(btrim(x)) ~ '^CVE-[0-9]{4}-[0-9]{4,11}$'
            ON CONFLICT DO NOTHING`);

        // Last: these lock out writers of findings and services until the end, and
        // checking the whole table at once is faster than checking each row
        await queryRunner.query(`ALTER TABLE "vulnerability_version_matches" ADD CONSTRAINT "FK_vulnerability_version_matches_asset_service" FOREIGN KEY ("assetServiceId") REFERENCES "asset_services"("id") ON DELETE SET NULL ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "vulnerability_version_matches" ADD CONSTRAINT "FK_vulnerability_version_matches_vulnerability" FOREIGN KEY ("vulnerabilityId") REFERENCES "vulnerabilities"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "vulnerability_cves" ADD CONSTRAINT "FK_vulnerability_cves_vulnerability" FOREIGN KEY ("vulnerabilityId") REFERENCES "vulnerabilities"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);

        // Attack surface queries tell potential findings apart; the role is missing where it could not be created
        await queryRunner.query(`DO $$
            BEGIN
              IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'asq_reader') THEN
                GRANT SELECT ON "vulnerability_version_matches" TO asq_reader;
              END IF;
            END $$`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        // Only their row in the dropped table tells them from confirmed findings
        await queryRunner.query(`DELETE FROM "vulnerabilities" v USING "vulnerability_version_matches" m WHERE v."id" = m."vulnerabilityId"`);
        await queryRunner.query(`DROP TRIGGER "vulnerability_cves_sync" ON "vulnerabilities"`);
        await queryRunner.query(`DROP FUNCTION "vulnerability_cves_sync"()`);
        await queryRunner.query(`ALTER TABLE "cve_affected_products" DROP CONSTRAINT "FK_cve_affected_products_cve"`);
        await queryRunner.query(`ALTER TABLE "vulnerability_cves" DROP CONSTRAINT "FK_vulnerability_cves_vulnerability"`);
        await queryRunner.query(`ALTER TABLE "product_version_cves" DROP CONSTRAINT "FK_product_version_cves_product_version"`);
        await queryRunner.query(`ALTER TABLE "product_version_cves" DROP CONSTRAINT "FK_product_version_cves_cve"`);
        await queryRunner.query(`ALTER TABLE "vulnerability_version_matches" DROP CONSTRAINT "FK_vulnerability_version_matches_vulnerability"`);
        await queryRunner.query(`ALTER TABLE "vulnerability_version_matches" DROP CONSTRAINT "FK_vulnerability_version_matches_asset_service"`);
        await queryRunner.query(`ALTER TABLE "vulnerability_version_matches" DROP CONSTRAINT "FK_vulnerability_version_matches_product_version"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_cve_affected_products_cveId"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_cve_affected_products_vendor_product"`);
        await queryRunner.query(`DROP TABLE "cve_affected_products"`);
        await queryRunner.query(`DROP TABLE "cve_epss"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_cve_lookups_nextAttemptAt"`);
        await queryRunner.query(`DROP TABLE "cve_lookups"`);
        await queryRunner.query(`DROP TABLE "cve_sources"`);
        await queryRunner.query(`DROP TABLE "cve_provider_settings"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_cve_sync_runs_createdAt"`);
        await queryRunner.query(`DROP TABLE "cve_sync_runs"`);
        await queryRunner.query(`DROP TABLE "cve_sync_states"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_vulnerability_cves_cveId_workspaceId"`);
        await queryRunner.query(`DROP TABLE "vulnerability_cves"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_product_version_cves_cveId"`);
        await queryRunner.query(`DROP TABLE "product_version_cves"`);
        await queryRunner.query(`DROP TABLE "cves"`);
        await queryRunner.query(`DROP TABLE "technology_cpe_mappings"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_vulnerability_version_matches_assetServiceId"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_vulnerability_version_matches_productVersionId"`);
        await queryRunner.query(`DROP TABLE "vulnerability_version_matches"`);
        await queryRunner.query(`DROP TABLE "product_versions"`);
    }

}
