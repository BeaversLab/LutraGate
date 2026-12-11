-- 0014 复合索引（ADR-0006 压测实证）：last_used_at 覆盖索引 + 按模型时间窗查日志。
CREATE INDEX IF NOT EXISTS idx_log_key_ts ON request_log(key_id, ts);
CREATE INDEX IF NOT EXISTS idx_log_model_ts ON request_log(client_model, ts);
