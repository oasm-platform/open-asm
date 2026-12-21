import { MigrationInterface, QueryRunner } from "typeorm";

export class AddWorkerObscuraBrowser1797735495777 implements MigrationInterface {
    name = 'AddWorkerObscuraBrowser1797735495777'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "workers" ADD "obscuraBrowser" boolean NOT NULL DEFAULT false`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "workers" DROP COLUMN "obscuraBrowser"`);
    }

}
