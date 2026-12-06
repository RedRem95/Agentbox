CREATE TABLE `task_groups` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`title` text NOT NULL,
	`prompt` text NOT NULL,
	`picked` text,
	`created_by` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `tasks` ADD `group_id` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `verify` text;--> statement-breakpoint
CREATE INDEX `tasks_group` ON `tasks` (`group_id`);