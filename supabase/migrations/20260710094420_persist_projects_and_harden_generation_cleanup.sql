create table if not exists public.projects (
  user_id uuid not null references public.profiles(id) on delete cascade,
  id text not null check (char_length(id) between 1 and 120),
  name text not null check (char_length(name) between 1 and 80),
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

create index if not exists projects_user_active_created_idx
  on public.projects(user_id, created_at)
  where archived_at is null;

create index if not exists generation_tasks_user_project_idx
  on public.generation_tasks(user_id, (coalesce(parameters ->> 'project_id', 'default')));

drop trigger if exists projects_set_updated_at on public.projects;
create trigger projects_set_updated_at
  before update on public.projects
  for each row execute procedure public.set_updated_at();

alter table public.projects enable row level security;
revoke all on table public.projects from public, anon, authenticated;

-- The browser uses the same-origin Express API for project mutations. Keep the
-- table server-only and grant the service role explicitly for new Supabase
-- projects where Data API grants are no longer automatic.
grant select, insert, update on table public.projects to service_role;
grant select, insert, update, delete on table public.profiles to service_role;
grant select, insert, update, delete on table public.ai_models to service_role;
grant select, insert, update, delete on table public.generation_tasks to service_role;
grant select, insert, update, delete on table public.generation_assets to service_role;

-- Recover project names already stored inside generation task parameters. The
-- newest task wins when a project was renamed locally in the old client.
insert into public.projects (user_id, id, name, created_at, updated_at)
select ranked.user_id, ranked.project_id, ranked.project_name, ranked.created_at, ranked.created_at
from (
  select distinct on (task.user_id, coalesce(nullif(task.parameters ->> 'project_id', ''), 'default'))
    task.user_id,
    coalesce(nullif(task.parameters ->> 'project_id', ''), 'default') as project_id,
    left(coalesce(nullif(task.parameters ->> 'project_name', ''), '未命名项目'), 80) as project_name,
    task.created_at
  from public.generation_tasks task
  order by task.user_id, coalesce(nullif(task.parameters ->> 'project_id', ''), 'default'), task.created_at desc
) ranked
on conflict (user_id, id) do update
set name = excluded.name,
    updated_at = greatest(public.projects.updated_at, excluded.updated_at);

insert into public.projects (user_id, id, name)
select profile.id, 'default', '未命名项目'
from public.profiles profile
on conflict (user_id, id) do nothing;

create or replace function public.archive_project(
  p_user_id uuid,
  p_project_id text
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_target public.projects;
  v_fallback public.projects;
begin
  -- Lock every active project in a stable order so two concurrent archive
  -- requests cannot deadlock while choosing each other's fallback project.
  perform 1
  from public.projects project
  where project.user_id = p_user_id
    and project.archived_at is null
  order by project.id
  for update;

  select * into v_target
  from public.projects project
  where project.user_id = p_user_id
    and project.id = p_project_id
    and project.archived_at is null;

  if v_target.id is null then
    raise exception 'PROJECT_NOT_FOUND';
  end if;

  select * into v_fallback
  from public.projects project
  where project.user_id = p_user_id
    and project.id <> p_project_id
    and project.archived_at is null
  order by project.created_at, project.id
  limit 1;

  if v_fallback.id is null then
    raise exception 'CANNOT_ARCHIVE_LAST_PROJECT';
  end if;

  update public.generation_tasks task
  set parameters = jsonb_set(
    jsonb_set(coalesce(task.parameters, '{}'::jsonb), '{project_id}', to_jsonb(v_fallback.id), true),
    '{project_name}',
    to_jsonb(v_fallback.name),
    true
  )
  where task.user_id = p_user_id
    and coalesce(task.parameters ->> 'project_id', 'default') = p_project_id;

  update public.projects project
  set archived_at = now()
  where project.user_id = p_user_id
    and project.id = p_project_id;

  return jsonb_build_object(
    'id', v_fallback.id,
    'name', v_fallback.name
  );
end;
$$;

revoke all on function public.archive_project(uuid,text) from public, anon, authenticated;
grant execute on function public.archive_project(uuid,text) to service_role;

-- Failed tasks must not retain asset rows that point at objects removed during
-- compensating cleanup. Storage deletion remains best-effort in the server.
create or replace function public.fail_generation_task(
  p_task_id uuid,
  p_error_message text,
  p_refund boolean default true
)
returns void
language plpgsql
security definer set search_path = ''
as $$
declare
  v_task public.generation_tasks;
begin
  select * into v_task
  from public.generation_tasks
  where id = p_task_id
  for update;

  if v_task.id is null or v_task.status <> 'processing' then
    return;
  end if;

  delete from public.generation_assets
  where task_id = p_task_id;

  update public.generation_tasks
  set status = 'failed',
      error_message = left(coalesce(p_error_message, 'Generation failed'), 1000),
      completed_at = now()
  where id = p_task_id;

  if p_refund then
    update public.profiles
    set credits = credits + v_task.credit_cost
    where id = v_task.user_id;
  end if;
end;
$$;

revoke all on function public.fail_generation_task(uuid,text,boolean) from public, anon, authenticated;
grant execute on function public.fail_generation_task(uuid,text,boolean) to service_role;
