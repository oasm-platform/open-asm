import { MigrationInterface, QueryRunner } from "typeorm";

export class AddWorkerStructuredConnectorData1797425887247 implements MigrationInterface {
    name = 'AddWorkerStructuredConnectorData1797425887247'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "workers" ADD "structuredConnectorData" boolean NOT NULL DEFAULT false`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "workers" DROP COLUMN "structuredConnectorData"`);
    }

}
