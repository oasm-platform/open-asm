import { MigrationInterface, QueryRunner } from 'typeorm';

export class BackfillTargetIpObservations1798450566668 implements MigrationInterface {
    public async up(queryRunner: QueryRunner): Promise<void> {
        // Data-only backfill: IP/CIDR targets created before target_ip
        // observations existed get theirs. The geolocation sweep discovers the
        // new observations by itself; no schema change. createdAt is the
        // asset's: ASQ reads it as firstSeen, so now() would make every old
        // address look newly found.
        await queryRunner.query(`
            INSERT INTO "ip_observations" ("createdAt", "workspaceId", "assetId", "ip", "source")
            SELECT a."createdAt", a."workspaceId", a.id,
                   CASE WHEN pg_input_is_valid(a.value, 'inet') THEN a.value::inet END,
                   'target_ip'
              FROM "assets" a
              JOIN "targets" t ON t.id = a."targetId"
             WHERE t.type IN ('IP', 'CIDR')
               AND a."workspaceId" IS NOT NULL
               AND pg_input_is_valid(a.value, 'inet')
            ON CONFLICT DO NOTHING
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            `DELETE FROM "ip_observations" WHERE source = 'target_ip'`,
        );
    }
}
