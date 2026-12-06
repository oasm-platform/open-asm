import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Workspace ban: the same three columns a banned user carries
 * (`banned`, `banReason`, `banExpires`), all nullable.
 *
 * The generator also emitted unrelated drift between the entities and the
 * database (constraints, indexes, defaults); that is not part of this change
 * and was removed.
 */
export class AddWorkspaceBan1796541686327 implements MigrationInterface {
    name = 'AddWorkspaceBan1796541686327'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "workspaces" ADD "banned" boolean`);
        await queryRunner.query(`ALTER TABLE "workspaces" ADD "banReason" text`);
        await queryRunner.query(`ALTER TABLE "workspaces" ADD "banExpires" date`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "workspaces" DROP COLUMN "banExpires"`);
        await queryRunner.query(`ALTER TABLE "workspaces" DROP COLUMN "banReason"`);
        await queryRunner.query(`ALTER TABLE "workspaces" DROP COLUMN "banned"`);
    }

}
