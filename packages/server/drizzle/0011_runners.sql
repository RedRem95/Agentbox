CREATE TABLE `runners` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`public_key` text NOT NULL,
	`hello` text,
	`draining` integer DEFAULT false NOT NULL,
	`purge` text DEFAULT '[]' NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`last_seen_at` text
);
--> statement-breakpoint
CREATE TABLE `snapshots` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` text NOT NULL,
	`at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`runner` text NOT NULL,
	`reason` text NOT NULL,
	`restic_id` text NOT NULL,
	`bytes` integer DEFAULT 0 NOT NULL,
	`added_bytes` integer DEFAULT 0 NOT NULL,
	`parts` text DEFAULT '[]' NOT NULL
);
--> statement-breakpoint
ALTER TABLE `projects` ADD `runner` text;--> statement-breakpoint
ALTER TABLE `projects` ADD `location` text;--> statement-breakpoint
ALTER TABLE `projects` ADD `snapshots` integer DEFAULT true NOT NULL;--> statement-breakpoint
-- projects that were started before have their data on the built-in runner
UPDATE `projects` SET `location` = 'local' WHERE `ssh_port` IS NOT NULL;
