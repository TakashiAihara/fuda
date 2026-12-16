-- Hand-written order: the column lands nullable so existing rows can be
-- backfilled before it is made NOT NULL, which is what every write sets.
ALTER TABLE "items" ADD COLUMN "search_text" text;--> statement-breakpoint
UPDATE "items" AS i
SET "search_text" = i."summary" || COALESCE(
  E'\n' || (
    SELECT string_agg(s."body" ->> 'text', E'\n' ORDER BY s."position")
    FROM "sections" AS s
    WHERE s."item_id" = i."id"
  ),
  ''
);--> statement-breakpoint
ALTER TABLE "items" ALTER COLUMN "search_text" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "items_search_text_idx" ON "items" USING gin ("search_text" gin_trgm_ops);