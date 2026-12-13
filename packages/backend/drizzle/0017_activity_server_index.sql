DROP INDEX `activity_server_at_idx`;--> statement-breakpoint
CREATE INDEX `activity_server_id_idx` ON `activity` (`server_id`,`id`);