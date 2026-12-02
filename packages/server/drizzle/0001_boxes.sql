CREATE TABLE `helper_plugins` (
	`name` text PRIMARY KEY NOT NULL,
	`yaml` text NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `helpers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` text NOT NULL,
	`name` text NOT NULL,
	`plugin` text NOT NULL,
	`shared` integer DEFAULT false NOT NULL,
	`cpus` real NOT NULL,
	`memory_gb` real NOT NULL,
	`env` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `helpers_project_name` ON `helpers` (`project_id`,`name`);--> statement-breakpoint
CREATE TABLE `leases` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`container` text NOT NULL,
	`helper` text NOT NULL,
	`holder` text NOT NULL,
	`purpose` text DEFAULT '' NOT NULL,
	`project` text,
	`acquired_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`expires_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `leases_container` ON `leases` (`container`);--> statement-breakpoint
CREATE TABLE `secrets` (
	`scope` text NOT NULL,
	`name` text NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `secrets_scope_name` ON `secrets` (`scope`,`name`);--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `shared_helpers` (
	`name` text PRIMARY KEY NOT NULL,
	`plugin` text NOT NULL,
	`cpus` real NOT NULL,
	`memory_gb` real NOT NULL,
	`env` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `projects` ADD `ssh_port` integer;--> statement-breakpoint
ALTER TABLE `projects` ADD `follow` text;--> statement-breakpoint
CREATE UNIQUE INDEX `projects_ssh_port_unique` ON `projects` (`ssh_port`);