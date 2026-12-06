-- Full-text search over chat messages (user and agent text, the first 4000 characters of each).
-- Trigram tokens: substrings of three or more characters match, in any language.
CREATE VIRTUAL TABLE `search_messages` USING fts5(`text`, tokenize = 'trigram');
--> statement-breakpoint
CREATE TRIGGER `search_messages_insert` AFTER INSERT ON `session_events`
WHEN new.`kind` IN ('user', 'agent') BEGIN
  INSERT INTO `search_messages` (rowid, `text`)
  VALUES (new.`id`, substr(coalesce(json_extract(new.`data`, '$.text'), ''), 1, 4000));
END;
--> statement-breakpoint
CREATE TRIGGER `search_messages_update` AFTER UPDATE OF `data` ON `session_events`
WHEN new.`kind` IN ('user', 'agent') BEGIN
  DELETE FROM `search_messages` WHERE rowid = old.`id`;
  INSERT INTO `search_messages` (rowid, `text`)
  VALUES (new.`id`, substr(coalesce(json_extract(new.`data`, '$.text'), ''), 1, 4000));
END;
--> statement-breakpoint
CREATE TRIGGER `search_messages_delete` AFTER DELETE ON `session_events`
WHEN old.`kind` IN ('user', 'agent') BEGIN
  DELETE FROM `search_messages` WHERE rowid = old.`id`;
END;
--> statement-breakpoint
INSERT INTO `search_messages` (rowid, `text`)
SELECT `id`, substr(coalesce(json_extract(`data`, '$.text'), ''), 1, 4000)
FROM `session_events` WHERE `kind` IN ('user', 'agent');
