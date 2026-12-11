CREATE TABLE `usage_history` (
	`server_id` text NOT NULL,
	`at` integer NOT NULL,
	`cpu_avg` real,
	`cpu_max` real,
	`memory_bytes` integer,
	`players` integer,
	PRIMARY KEY(`server_id`, `at`)
);
--> statement-breakpoint
CREATE INDEX `usage_history_at_idx` ON `usage_history` (`at`);