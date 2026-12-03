CREATE TABLE `tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`agent` text NOT NULL,
	`title` text NOT NULL,
	`prompt` text NOT NULL,
	`state` text DEFAULT 'queued' NOT NULL,
	`detail` text,
	`session_id` text,
	`repos` text NOT NULL,
	`port_base` integer,
	`env` text DEFAULT '{}' NOT NULL,
	`result` text,
	`follow_ups` integer DEFAULT 0 NOT NULL,
	`started_box` integer DEFAULT false NOT NULL,
	`worktrees` text DEFAULT 'none' NOT NULL,
	`runtime_minutes` integer,
	`created_by` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`started_at` text,
	`finished_at` text,
	`deadline` text,
	`waiting_since` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `tasks_project` ON `tasks` (`project_id`,`created_at`);