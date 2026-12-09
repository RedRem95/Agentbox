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
CREATE INDEX `knowledge_chunks_vault` ON `knowledge_chunks` (`vault_id`);