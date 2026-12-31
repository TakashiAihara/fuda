CREATE TABLE "imports" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"source" text NOT NULL,
	"source_key" text NOT NULL,
	"counts" jsonb NOT NULL,
	"backup_name" text NOT NULL,
	"imported_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "imports_source_source_key_key" UNIQUE("source","source_key"),
	CONSTRAINT "imports_source_check" CHECK ("imports"."source" in ('kaneo'))
);
--> statement-breakpoint
CREATE TABLE "nodes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"parent_id" uuid,
	"position" text collate "C" NOT NULL,
	"text" text NOT NULL,
	"note" text,
	"links" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"markers" text[] DEFAULT '{}' NOT NULL,
	"collapsed" boolean DEFAULT false NOT NULL,
	"role" text,
	"task_state" text,
	"recipient" text,
	"held_by" text,
	"held_at" timestamp with time zone,
	"worked_since" timestamp with time zone,
	"moved_at" timestamp with time zone,
	"finished_by" text,
	"finished_at" timestamp with time zone,
	"hand_id" uuid,
	"handed_at" timestamp with time zone,
	"hand_from" text,
	"due_on" date,
	"planned_on" date,
	"planned_time" time,
	"repeat" jsonb,
	"next_round_id" uuid,
	"added_by" text NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"changed_by" text NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"person_edited_at" timestamp with time zone,
	"imported_from" jsonb,
	CONSTRAINT "nodes_parent_id_position_key" UNIQUE NULLS NOT DISTINCT("parent_id","position"),
	CONSTRAINT "nodes_position_check" CHECK ("nodes"."position" ~ '^[0-9A-Za-z]*[1-9A-Za-z]$'),
	CONSTRAINT "nodes_parent_id_check" CHECK ("nodes"."parent_id" <> "nodes"."id"),
	CONSTRAINT "nodes_role_check" CHECK ("nodes"."role" in ('project', 'task')),
	CONSTRAINT "nodes_markers_check" CHECK (
        "nodes"."markers" <@ array['priority-1', 'priority-2', 'priority-3', 'priority-4', 'doing', 'done', 'flag', 'star', 'question']
        and array_position("nodes"."markers", null) is null
        and ('priority-1' = any("nodes"."markers"))::int + ('priority-2' = any("nodes"."markers"))::int + ('priority-3' = any("nodes"."markers"))::int + ('priority-4' = any("nodes"."markers"))::int <= 1
        and not "nodes"."markers" @> array['doing', 'done']
      ),
	CONSTRAINT "nodes_task_markers_check" CHECK ("nodes"."role" is distinct from 'task' or not "nodes"."markers" && array['doing', 'done']),
	CONSTRAINT "nodes_task_state_check" CHECK (
        ("nodes"."role" is not distinct from 'task') = ("nodes"."task_state" is not null)
        and ("nodes"."task_state" is null or "nodes"."task_state" in ('not_started', 'in_progress', 'done'))
      ),
	CONSTRAINT "nodes_task_columns_check" CHECK (
        "nodes"."role" is not distinct from 'task'
        or num_nonnulls(
          "nodes"."recipient", "nodes"."worked_since", "nodes"."due_on", "nodes"."planned_on", "nodes"."repeat",
          "nodes"."next_round_id"
        ) = 0
      ),
	CONSTRAINT "nodes_held_check" CHECK (
        num_nonnulls("nodes"."held_by", "nodes"."held_at")
          = case when "nodes"."task_state" = 'in_progress' then 2 else 0 end
        and ("nodes"."moved_at" is null or "nodes"."held_by" is not null)
      ),
	CONSTRAINT "nodes_finished_check" CHECK (
        num_nonnulls("nodes"."finished_by", "nodes"."finished_at")
          = case when "nodes"."task_state" = 'done' then 2 else 0 end
      ),
	CONSTRAINT "nodes_worked_since_check" CHECK ("nodes"."task_state" is null or "nodes"."task_state" = 'not_started' or "nodes"."worked_since" is not null),
	CONSTRAINT "nodes_hand_check" CHECK (
        ("nodes"."hand_id" is null) = ("nodes"."handed_at" is null)
        and ("nodes"."hand_from" is null or "nodes"."hand_id" is not null)
        and ("nodes"."hand_id" is null or "nodes"."task_state" is not distinct from 'not_started')
      ),
	CONSTRAINT "nodes_planned_time_check" CHECK ("nodes"."planned_time" is null or "nodes"."planned_on" is not null)
);
--> statement-breakpoint
CREATE TABLE "senders" (
	"sender" text PRIMARY KEY NOT NULL,
	"via" text NOT NULL,
	"last_written_at" timestamp with time zone NOT NULL,
	CONSTRAINT "senders_via_check" CHECK ("senders"."via" in ('api', 'import'))
);
--> statement-breakpoint
CREATE TABLE "suggestions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"sender" text NOT NULL,
	"kind" text NOT NULL,
	"node_id" uuid,
	"other_node_id" uuid,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"state" text DEFAULT 'waiting' NOT NULL,
	"outcome_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	"adopted_node_id" uuid,
	CONSTRAINT "suggestions_kind_check" CHECK ("suggestions"."kind" in ('add', 'edit', 'move', 'merge', 'delete')),
	CONSTRAINT "suggestions_state_check" CHECK ("suggestions"."state" in ('waiting', 'adopted', 'adopted_rewritten', 'rejected', 'dropped')),
	CONSTRAINT "suggestions_nodes_check" CHECK (
        ("suggestions"."kind" = 'add' or "suggestions"."node_id" is not null)
        and ("suggestions"."kind" <> 'merge' or "suggestions"."other_node_id" is not null)
        and ("suggestions"."kind" in ('move', 'merge') or "suggestions"."other_node_id" is null)
      ),
	CONSTRAINT "suggestions_settled_check" CHECK (("suggestions"."state" = 'waiting') = ("suggestions"."settled_at" is null)),
	CONSTRAINT "suggestions_adopted_check" CHECK ("suggestions"."adopted_node_id" is null or "suggestions"."state" in ('adopted', 'adopted_rewritten'))
);
--> statement-breakpoint
ALTER TABLE "activity" ADD COLUMN "task_node_id" uuid;--> statement-breakpoint
ALTER TABLE "items" ADD COLUMN "task_node_id" uuid;--> statement-breakpoint
ALTER TABLE "items" ADD COLUMN "origin_node_id" uuid;--> statement-breakpoint
ALTER TABLE "nodes" ADD CONSTRAINT "nodes_parent_id_nodes_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."nodes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nodes" ADD CONSTRAINT "nodes_next_round_id_nodes_id_fk" FOREIGN KEY ("next_round_id") REFERENCES "public"."nodes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "nodes_role_task_state_idx" ON "nodes" USING btree ("role","task_state");--> statement-breakpoint
CREATE INDEX "nodes_held_by_idx" ON "nodes" USING btree ("held_by") WHERE "nodes"."held_by" is not null;--> statement-breakpoint
CREATE INDEX "nodes_planned_on_idx" ON "nodes" USING btree ("planned_on") WHERE "nodes"."role" = 'task';--> statement-breakpoint
CREATE INDEX "nodes_due_on_idx" ON "nodes" USING btree ("due_on") WHERE "nodes"."role" = 'task';--> statement-breakpoint
CREATE INDEX "nodes_next_round_id_idx" ON "nodes" USING btree ("next_round_id") WHERE "nodes"."next_round_id" is not null;--> statement-breakpoint
CREATE INDEX "suggestions_waiting_sender_idx" ON "suggestions" USING btree ("sender") WHERE "suggestions"."state" = 'waiting';--> statement-breakpoint
ALTER TABLE "activity" ADD CONSTRAINT "activity_task_node_id_nodes_id_fk" FOREIGN KEY ("task_node_id") REFERENCES "public"."nodes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "items" ADD CONSTRAINT "items_task_node_id_nodes_id_fk" FOREIGN KEY ("task_node_id") REFERENCES "public"."nodes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "items" ADD CONSTRAINT "items_origin_node_id_nodes_id_fk" FOREIGN KEY ("origin_node_id") REFERENCES "public"."nodes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activity_task_node_id_written_at_idx" ON "activity" USING btree ("task_node_id","written_at");--> statement-breakpoint
CREATE INDEX "items_task_node_id_idx" ON "items" USING btree ("task_node_id");--> statement-breakpoint
CREATE INDEX "items_origin_node_id_idx" ON "items" USING btree ("origin_node_id") WHERE "items"."origin_node_id" is not null;--> statement-breakpoint
-- Added by hand: everyone who wrote before this table existed. The person is in
-- it too; the list of people to write to leaves them out when it is read.
INSERT INTO "senders" ("sender", "via", "last_written_at")
SELECT "sender", 'api', max("at")
FROM (
  SELECT "sender", "created_at" AS "at" FROM "items"
  UNION ALL
  SELECT "sender", "written_at" FROM "activity"
) AS "written"
GROUP BY "sender";
