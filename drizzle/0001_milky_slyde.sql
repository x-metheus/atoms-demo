DROP INDEX "projects_visitor_updated_idx";--> statement-breakpoint
CREATE INDEX "projects_updated_idx" ON "projects" USING btree ("updated_at");--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "visitor_id";