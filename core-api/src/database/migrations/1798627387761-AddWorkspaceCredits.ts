import { MigrationInterface, QueryRunner } from "typeorm";

export class AddWorkspaceCredits1798627387761 implements MigrationInterface {
    name = 'AddWorkspaceCredits1798627387761'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "ee_workspace_plans" ("workspaceId" uuid NOT NULL, "ownerUserId" uuid NOT NULL, "planCode" character varying NOT NULL, "snapshot" jsonb NOT NULL, "periodAnchor" TIMESTAMP WITH TIME ZONE NOT NULL, "version" bigint NOT NULL DEFAULT '0', "creditsRevokedBefore" TIMESTAMP WITH TIME ZONE, "status" character varying NOT NULL, "syncedAt" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_ee_wp" PRIMARY KEY ("workspaceId"))`);
        await queryRunner.query(`CREATE INDEX "IDX_ee_wp_owner" ON "ee_workspace_plans" ("ownerUserId") `);
        await queryRunner.query(`CREATE TABLE "ee_workspace_credit_transactions" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "seq" bigint GENERATED ALWAYS AS IDENTITY NOT NULL, "workspaceId" uuid NOT NULL, "type" character varying NOT NULL, "status" character varying NOT NULL, "amount" integer NOT NULL, "balanceAfter" integer, "idempotencyKey" character varying(200) NOT NULL, "sourceTransactionId" uuid, "grantCategory" character varying, "grantStartsAt" TIMESTAMP WITH TIME ZONE, "grantExpiresAt" TIMESTAMP WITH TIME ZONE, "reason" character varying, "rejectReason" character varying, "metadata" jsonb, "createdBy" uuid, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "postedAt" TIMESTAMP WITH TIME ZONE, CONSTRAINT "UQ_ee_wct_workspace_key" UNIQUE ("workspaceId", "idempotencyKey"), CONSTRAINT "UQ_ee_wct_seq" UNIQUE ("seq"), CONSTRAINT "CHK_ee_wct_amount_nonzero" CHECK ("amount" <> 0), CONSTRAINT "PK_ee_wct" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_ee_wct_source" ON "ee_workspace_credit_transactions" ("sourceTransactionId") WHERE "sourceTransactionId" IS NOT NULL`);
        await queryRunner.query(`CREATE INDEX "IDX_ee_wct_pending" ON "ee_workspace_credit_transactions" ("workspaceId", "seq") WHERE "status" = 'pending'`);
        await queryRunner.query(`CREATE INDEX "IDX_ee_wct_workspace_seq" ON "ee_workspace_credit_transactions" ("workspaceId", "seq") `);
        await queryRunner.query(`CREATE TABLE "ee_workspace_credit_grants" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "seq" bigint GENERATED ALWAYS AS IDENTITY NOT NULL, "workspaceId" uuid NOT NULL, "category" character varying NOT NULL, "amount" integer NOT NULL, "remaining" integer NOT NULL, "startsAt" TIMESTAMP WITH TIME ZONE NOT NULL, "expiresAt" TIMESTAMP WITH TIME ZONE NOT NULL, "revokedAt" TIMESTAMP WITH TIME ZONE, "transactionId" uuid NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_ee_wcg_transaction" UNIQUE ("transactionId"), CONSTRAINT "UQ_ee_wcg_seq" UNIQUE ("seq"), CONSTRAINT "CHK_ee_wcg_window" CHECK ("expiresAt" > "startsAt"), CONSTRAINT "CHK_ee_wcg_remaining_range" CHECK ("remaining" >= 0 AND "remaining" <= "amount"), CONSTRAINT "CHK_ee_wcg_amount_positive" CHECK ("amount" > 0), CONSTRAINT "PK_ee_wcg" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_ee_wcg_expires_open" ON "ee_workspace_credit_grants" ("expiresAt") WHERE "remaining" > 0`);
        await queryRunner.query(`CREATE INDEX "IDX_ee_wcg_workspace_expires_open" ON "ee_workspace_credit_grants" ("workspaceId", "expiresAt") WHERE "remaining" > 0`);
        await queryRunner.query(`CREATE TABLE "ee_workspace_credit_allocations" ("transactionId" uuid NOT NULL, "grantId" uuid NOT NULL, "amount" integer NOT NULL, CONSTRAINT "CHK_ee_wca_amount_nonzero" CHECK ("amount" <> 0), CONSTRAINT "PK_ee_wca" PRIMARY KEY ("transactionId", "grantId"))`);
        await queryRunner.query(`CREATE INDEX "IDX_ee_wca_grant" ON "ee_workspace_credit_allocations" ("grantId") `);
        await queryRunner.query(`CREATE TABLE "ee_workspace_credits" ("workspaceId" uuid NOT NULL, "monthlyAllowance" integer, "periodAnchor" TIMESTAMP WITH TIME ZONE NOT NULL, "periodStart" TIMESTAMP WITH TIME ZONE NOT NULL, "periodEnd" TIMESTAMP WITH TIME ZONE NOT NULL, "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "CHK_ee_wc_allowance_nonneg" CHECK ("monthlyAllowance" >= 0), CONSTRAINT "PK_ee_wc" PRIMARY KEY ("workspaceId"))`);
        await queryRunner.query(`CREATE INDEX "IDX_ee_wc_period_end" ON "ee_workspace_credits" ("periodEnd") `);
        await queryRunner.query(`ALTER TABLE "ee_workspace_credit_allocations" ADD CONSTRAINT "FK_ee_wca_grant" FOREIGN KEY ("grantId") REFERENCES "ee_workspace_credit_grants"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "ee_workspace_credit_allocations" ADD CONSTRAINT "FK_ee_wca_transaction" FOREIGN KEY ("transactionId") REFERENCES "ee_workspace_credit_transactions"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "ee_workspace_credits" ADD CONSTRAINT "FK_ee_wc_workspace" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "ee_workspace_credits" DROP CONSTRAINT "FK_ee_wc_workspace"`);
        await queryRunner.query(`ALTER TABLE "ee_workspace_credit_allocations" DROP CONSTRAINT "FK_ee_wca_transaction"`);
        await queryRunner.query(`ALTER TABLE "ee_workspace_credit_allocations" DROP CONSTRAINT "FK_ee_wca_grant"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_ee_wc_period_end"`);
        await queryRunner.query(`DROP TABLE "ee_workspace_credits"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_ee_wca_grant"`);
        await queryRunner.query(`DROP TABLE "ee_workspace_credit_allocations"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_ee_wcg_workspace_expires_open"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_ee_wcg_expires_open"`);
        await queryRunner.query(`DROP TABLE "ee_workspace_credit_grants"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_ee_wct_workspace_seq"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_ee_wct_pending"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_ee_wct_source"`);
        await queryRunner.query(`DROP TABLE "ee_workspace_credit_transactions"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_ee_wp_owner"`);
        await queryRunner.query(`DROP TABLE "ee_workspace_plans"`);
    }

}
