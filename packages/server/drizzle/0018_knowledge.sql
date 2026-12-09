CREATE TABLE `knowledge_chunks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`note_id` integer NOT NULL,
	`vault_id` text NOT NULL,
	`seq` integer NOT NULL,
	`text` text NOT NULL,
	`model` text,
	`vector` blob,
	FOREIGN KEY (`note_id`) REFERENCES `knowledge_notes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_chunks_note_seq` ON `knowledge_chunks` (`note_id`,`seq`);--> statement-breakpoint
CREATE INDEX `knowledge_chunks_vault` ON `knowledge_chunks` (`vault_id`);--> statement-breakpoint
CREATE TABLE `knowledge_notes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`vault_id` text NOT NULL,
	`path` text NOT NULL,
	`title` text NOT NULL,
	`tags` text NOT NULL,
	`links` text NOT NULL,
	`always` integer DEFAULT false NOT NULL,
	`body` text NOT NULL,
	`hash` text NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_by` text NOT NULL,
	FOREIGN KEY (`vault_id`) REFERENCES `knowledge_vaults`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_notes_vault_path` ON `knowledge_notes` (`vault_id`,`path`);--> statement-breakpoint
CREATE TABLE `knowledge_proposals` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`vault_id` text NOT NULL,
	`path` text NOT NULL,
	`action` text NOT NULL,
	`content` text,
	`before` text,
	`base_hash` text,
	`reason` text NOT NULL,
	`state` text DEFAULT 'open' NOT NULL,
	`project_id` text,
	`session_id` text,
	`task_id` text,
	`agent` text,
	`question_id` integer,
	`decided_by` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`decided_at` text,
	FOREIGN KEY (`vault_id`) REFERENCES `knowledge_vaults`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `knowledge_proposals_vault_state` ON `knowledge_proposals` (`vault_id`,`state`);--> statement-breakpoint
CREATE TABLE `knowledge_rules` (
	`vault_id` text NOT NULL,
	`project` text NOT NULL,
	`agent` text NOT NULL,
	`level` text NOT NULL,
	FOREIGN KEY (`vault_id`) REFERENCES `knowledge_vaults`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_rules_key` ON `knowledge_rules` (`vault_id`,`project`,`agent`);--> statement-breakpoint
CREATE TABLE `knowledge_vaults` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`kind` text NOT NULL,
	`project_id` text,
	`auto_approve` integer DEFAULT false NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
-- Full-text search over notes: title and body, trigram tokens like the chat search.
CREATE VIRTUAL TABLE `search_notes` USING fts5(`title`, `body`, tokenize = 'trigram');
--> statement-breakpoint
CREATE TRIGGER `search_notes_insert` AFTER INSERT ON `knowledge_notes` BEGIN
  INSERT INTO `search_notes` (rowid, `title`, `body`) VALUES (new.`id`, new.`title`, new.`body`);
END;
--> statement-breakpoint
CREATE TRIGGER `search_notes_update` AFTER UPDATE OF `title`, `body` ON `knowledge_notes` BEGIN
  DELETE FROM `search_notes` WHERE rowid = old.`id`;
  INSERT INTO `search_notes` (rowid, `title`, `body`) VALUES (new.`id`, new.`title`, new.`body`);
END;
--> statement-breakpoint
CREATE TRIGGER `search_notes_delete` AFTER DELETE ON `knowledge_notes` BEGIN
  DELETE FROM `search_notes` WHERE rowid = old.`id`;
END;
