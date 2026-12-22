ALTER TABLE `backups` ADD `check_state` text;--> statement-breakpoint
ALTER TABLE `backups` ADD `check_error` text;--> statement-breakpoint
ALTER TABLE `backups` ADD `check_error_ref` text;--> statement-breakpoint
ALTER TABLE `backups` ADD `checked_at` integer;