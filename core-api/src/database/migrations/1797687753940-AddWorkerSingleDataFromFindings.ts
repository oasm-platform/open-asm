import { MigrationInterface, QueryRunner } from "typeorm";

export class AddWorkerSingleDataFromFindings1797687753940 implements MigrationInterface {
    name = 'AddWorkerSingleDataFromFindings1797687753940'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "workers" ADD "singleDataFromFindings" boolean NOT NULL DEFAULT false`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "workers" DROP COLUMN "singleDataFromFindings"`);
    }

}
