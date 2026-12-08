import { MigrationInterface, QueryRunner } from "typeorm";

export class AddWorkspaceProxyHeaders1796708664979 implements MigrationInterface {
    name = 'AddWorkspaceProxyHeaders1796708664979'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "workspace_proxies" ADD "headers" jsonb`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "workspace_proxies" DROP COLUMN "headers"`);
    }

}
