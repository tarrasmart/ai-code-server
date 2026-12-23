-- The opt-in milestone ping also counts a limit sheet shown (one code per limit) and a free trial started. SQLite
-- cannot change a CHECK in place, so the rows move into a new table with the longer list.
CREATE TABLE milestones_daily_rebuild (
  day         TEXT    NOT NULL,
  milestone   TEXT    NOT NULL CHECK (milestone IN ('workspace_ready', 'agent_session_within_24h', 'survived_10_min_screen_off', 'limit_sheet_agent_session', 'limit_sheet_shell', 'limit_sheet_host', 'limit_sheet_link', 'limit_sheet_share', 'limit_sheet_work_separately', 'limit_sheet_pushes', 'limit_sheet_deploy_target', 'limit_sheet_theme', 'limit_sheet_phones', 'trial_started')),
  app_version TEXT    NOT NULL,
  count       INTEGER NOT NULL,
  PRIMARY KEY (day, milestone, app_version)
) STRICT;
INSERT INTO milestones_daily_rebuild (day, milestone, app_version, count) SELECT day, milestone, app_version, count FROM milestones_daily;
DROP TABLE milestones_daily;
ALTER TABLE milestones_daily_rebuild RENAME TO milestones_daily;
