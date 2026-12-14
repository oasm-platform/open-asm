import { MigrationInterface, QueryRunner } from "typeorm";

export class AddIpGeolocations1797143249601 implements MigrationInterface {
    name = 'AddIpGeolocations1797143249601'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "ip_geolocations" ("ip" inet NOT NULL, "status" character varying(16) NOT NULL DEFAULT 'PENDING', "countryCode" character(2), "countryName" character varying(100), "continentCode" character(2), "regionName" character varying(100), "city" character varying(100), "asn" bigint, "asOrg" character varying(200), "isp" character varying(200), "source" character varying(32), "geoUpdatedAt" TIMESTAMP WITH TIME ZONE, "geoChangedAt" TIMESTAMP WITH TIME ZONE, "nextRefreshAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "failureCount" integer NOT NULL DEFAULT '0', "lastError" character varying(200), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_b71ba534ead32a02497ac3a16d2" PRIMARY KEY ("ip"))`);
        await queryRunner.query(`CREATE INDEX "IDX_ip_geolocations_countryCode_ip" ON "ip_geolocations" ("countryCode", "ip") `);
        await queryRunner.query(`CREATE INDEX "IDX_ip_geolocations_nextRefreshAt" ON "ip_geolocations" ("nextRefreshAt") `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX "public"."IDX_ip_geolocations_nextRefreshAt"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_ip_geolocations_countryCode_ip"`);
        await queryRunner.query(`DROP TABLE "ip_geolocations"`);
    }

}
