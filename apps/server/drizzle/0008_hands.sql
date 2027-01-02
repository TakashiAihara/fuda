ALTER TABLE "nodes" DROP CONSTRAINT "nodes_hand_check";--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "hand_state" text;--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "hand_error" text;--> statement-breakpoint
ALTER TABLE "nodes" ADD CONSTRAINT "nodes_hand_check" CHECK (
        ("nodes"."hand_id" is null) = ("nodes"."handed_at" is null)
        and ("nodes"."hand_id" is null) = ("nodes"."hand_state" is null)
        and ("nodes"."hand_state" is null or "nodes"."hand_state" in ('asked', 'claimed', 'started', 'failed'))
        and ("nodes"."hand_error" is null or "nodes"."hand_state" is not distinct from 'failed')
        and ("nodes"."hand_from" is null or "nodes"."hand_id" is not null)
        and ("nodes"."hand_id" is null or "nodes"."task_state" is not distinct from 'not_started')
      );