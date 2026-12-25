import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddUserSettings1798130707889 implements MigrationInterface {
  name = 'AddUserSettings1798130707889';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" ADD "settings" jsonb`);
    // The WORKSPACE_CREATED type no longer exists. Recipients cascade; down()
    // cannot restore the rows.
    await queryRunner.query(
      `DELETE FROM "notifications" WHERE "type" = 'WORKSPACE_CREATED'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "settings"`);
  }
}
