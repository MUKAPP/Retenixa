CREATE INDEX context_connection_idx ON contexts(id,connection_id);
CREATE INDEX context_project_connection_idx ON contexts(project_id,connection_id);
CREATE INDEX project_location_project_idx ON project_locations(project_id,identity_key);
CREATE INDEX project_merge_source_idx ON project_merges(source_project_id,merged_at DESC,id DESC);
CREATE INDEX checkpoint_recent_idx ON checkpoints(project_id,created_at DESC,id);
CREATE INDEX checkpoint_task_time_idx ON checkpoints(project_id,task_id,created_at DESC);
