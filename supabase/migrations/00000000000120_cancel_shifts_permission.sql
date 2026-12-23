-- Only named people may cancel an evening (or restore a cancelled one):
-- Doron Baranes and Roi Eilam. The flag lives on app_users and can only be
-- changed in the database itself (a migration or the SQL editor), never
-- from the app, so an administrator can't grant it to themselves.

alter table app_users add column can_cancel_shifts boolean not null default false;

update app_users set can_cancel_shifts = true
where id in (
  '21fe4736-9577-44b6-95b6-81c7d2f8d887', -- דורון ברנס
  '0f3f2464-0488-4483-8547-b08afd8f9c68'  -- רועי עילם
);

create or replace function guard_can_cancel_shifts()
returns trigger
language plpgsql
as $$
begin
  if new.can_cancel_shifts is distinct from old.can_cancel_shifts and auth.uid() is not null then
    raise exception 'can_cancel_shifts can only be changed in the database';
  end if;
  return new;
end;
$$;

create trigger app_users_guard_can_cancel_shifts
  before update on app_users
  for each row execute function guard_can_cancel_shifts();

create or replace function can_cancel_shifts()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select can_cancel_shifts from app_users where id = auth.uid() and status = 'approved'),
    false
  );
$$;

-- Cancelling (status -> cancelled) or restoring (cancelled -> anything else)
-- an evening needs the flag. Server jobs with no signed-in user are unaffected.
create or replace function guard_shift_cancellation()
returns trigger
language plpgsql
as $$
begin
  if auth.uid() is not null
    and (new.status = 'cancelled') is distinct from (old.status = 'cancelled')
    and not can_cancel_shifts()
  then
    raise exception 'only authorized people can cancel or restore a shift';
  end if;
  return new;
end;
$$;

create trigger shifts_guard_cancellation
  before update on shifts
  for each row execute function guard_shift_cancellation();
