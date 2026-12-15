ALTER TABLE "activity" DROP CONSTRAINT "activity_section_id_sections_id_fk";
--> statement-breakpoint
ALTER TABLE "activity" ADD CONSTRAINT "activity_section_id_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "public"."sections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activity_written_at_id_idx" ON "activity" USING btree ("written_at" desc,"id" desc);