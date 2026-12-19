import { MigrationInterface, QueryRunner } from "typeorm";

export class AddSsoProviderAllowedRoles1797681783326 implements MigrationInterface {
    name = 'AddSsoProviderAllowedRoles1797681783326'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "sso_providers" ADD "allowedRoleValues" text array NOT NULL DEFAULT '{}'`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "sso_providers" DROP COLUMN "allowedRoleValues"`);
    }

}
