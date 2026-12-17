-- Read-only. Capture twice in the same project; do not reset shared statistics.
-- If pg_stat_statements is outside extensions, use its actual schema.
select
  statement_timestamp() as sampled_at,
  s.queryid::text as statement_id,
  substring(lower(s.query) from
    '(sub_schedule_assignments|schedule_assignments|overtime_claims|manual_overtime_postings|completed_sets|profiles|mutual_shift_posting_dates|employees|schedule_competencies|schedules)'
  ) as first_matching_relation,
  s.calls,
  s.total_exec_time as total_ms,
  s.mean_exec_time as mean_ms,
  s.rows as result_rows,
  s.shared_blks_hit,
  s.shared_blks_read,
  s.temp_blks_written
from extensions.pg_stat_statements as s
join pg_roles as r on r.oid = s.userid
where s.dbid = (select oid from pg_database where datname = current_database())
  and r.rolname = 'service_role'
  and s.toplevel
  and s.query ~* '^\s*(with|select)\s'
  and s.query !~* '\m(insert|update|delete|merge|pg_stat_statements)\M'
  and s.query ~* '(assignments|overtime_claims|manual_overtime_postings|completed_sets|profiles|mutual_shift_posting_dates|employees|schedule_competencies|schedules)'
order by s.total_exec_time desc;
