CREATE TABLE `helper_spaces` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`container` text NOT NULL,
	`helper` text NOT NULL,
	`project_id` text NOT NULL,
	`task` text DEFAULT '' NOT NULL,
	`detach` text NOT NULL,
	`state` text NOT NULL,
	`error` text,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `helper_spaces_key` ON `helper_spaces` (`container`,`project_id`,`task`);