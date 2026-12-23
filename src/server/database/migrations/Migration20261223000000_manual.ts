import { Migration } from "@mikro-orm/migrations";

export class Migration20261223000000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(
      `alter table "access_grant_db" add column if not exists "auid_display_names" jsonb not null default '{}';`
    );
  }

  override async down(): Promise<void> {
    this.addSql(`alter table "access_grant_db" drop column if exists "auid_display_names";`);
  }
}
