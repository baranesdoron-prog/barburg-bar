import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'

import { supabase } from '@/lib/supabase'
import { useAppUserContext } from '@/lib/outletContext'
import { ROLES_MANAGING_SHIFTS } from '@/lib/roleLabels'
import { effectiveStatusLabels, effectiveStatusBadgeClass, shiftTypeLabel } from '@/lib/shiftLabels'
import {
  sundaysInYear,
  EARLIEST_WEEK_START,
  weekLabelFormatter,
  YEAR_OPTIONS,
  toDateStr,
  activeWeekStart,
  addDays,
  shiftDateOfWeek,
} from '@/lib/weeklyChecklist'
import { formatTime } from '@/lib/utils'
import { cn } from '@/lib/utils'
import { useConfirmAssign, type ConfirmAssignState } from '@/hooks/useConfirmAssign'
import { ConfirmAssignDialog } from '@/components/ConfirmAssignDialog'
import { useInfoDialog } from '@/hooks/useInfoDialog'
import type { InfoDialogState } from '@/hooks/useInfoDialog'
import { InfoDialog } from '@/components/InfoDialog'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import type { Shift, ShiftAssignment, ShiftAssignmentRole, ShiftType } from '@/lib/types'

const selectClass =
  'border-input flex h-7 rounded-md border bg-transparent px-1.5 py-0 text-xs shadow-xs outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]'

const currentYear = new Date().getFullYear()

// Weeks starting before this are "old" and live in the archive instead of
// the main list -- once a week's shift is no longer the current/next one,
// it moves to the archive right away.
export const ARCHIVE_CUTOFF = toDateStr(activeWeekStart())

// activeWeekStart() rolls to next week the moment it's Friday/Saturday --
// but the just-finished Thursday closing shift ends at 00:30 Friday, so it
// becomes waiting_for_closure at essentially the same moment its week
// would otherwise vanish from this list. Always fetch one extra week back
// so that week's shift data is available to check.
export const FETCH_FROM = toDateStr(addDays(activeWeekStart(), -7))

// A week still needs to be shown even after rolling past ARCHIVE_CUTOFF if
// it has a shift still waiting to be closed -- otherwise the "סגירת
// משמרת" button becomes unreachable right when it's needed.
//
// Only the closing shift counts: closing the evening completes the closing
// shift alone, so a past opening shift reads "waiting for closure" forever
// and would otherwise make every past week look unclosed.
export function weekNeedsClosing(shifts: WeekShifts) {
  return (
    shifts.closing?.effective_status === 'waiting_for_closure' ||
    shifts.closing?.effective_status === 'reopened'
  )
}

// Area manager and area supervisor run on their own hours, distinct from
// the shift's own bartender-facing start/end times shown in ColumnHeader --
// display only, doesn't change shifts.start_time or any self-assign window.
// Both are whole-evening duties, one continuous window, not split into
// opening/closing like bartender's real shift-backed hours.
export const AREA_SUPERVISOR_HOURS = '19:45–00:30'

export interface Employee {
  id: string
  full_name: string
}

// "Senior" is per position, not one blanket status -- someone can be a
// senior area manager without being a senior bartender. Each duty has its
// own count and its own senior flag (2+ lifetime shifts in that specific
// duty, OR the matching employees.is_senior_* manual override for staff
// whose history predates this app's shift history).
export type Duty = 'bartender' | 'area_manager' | 'area_supervisor' | 'bar_manager'

export interface ShiftCountInfo {
  bartender: { count: number; senior: boolean }
  area_manager: { count: number; senior: boolean }
  area_supervisor: { count: number; senior: boolean }
  bar_manager: { count: number; senior: boolean }
}

export interface WeekShifts {
  opening?: Shift
  closing?: Shift
}

export function friendlyAssignmentError(error: { code?: string; message: string }) {
  if (error.code === '23503') return 'לא ניתן להסיר — כבר נרשמה נוכחות למשמרת זו'
  if (error.code === '23505') return 'העובד/ת כבר משובץ/ת בערב הזה בתפקיד אחר. כל אחד יכול למלא תפקיד אחד בכל ערב.'
  return error.message
}

const SENIOR_SHIFT_THRESHOLD = 2

// Shown next to a name everywhere it's assigned: how many shifts this
// person has actually worked in this specific duty, with a star once
// they're senior for it.
export function nameWithCount(name: string, shiftCounts: Record<string, ShiftCountInfo>, employeeId: string, duty: Duty) {
  const info = shiftCounts[employeeId]?.[duty]
  return `${name} (${info?.count ?? 0})${info?.senior ? ' ⭐' : ''}`
}

function hasSenior(people: { employee_id: string }[], shiftCounts: Record<string, ShiftCountInfo>, duty: Duty) {
  return people.some((p) => shiftCounts[p.employee_id]?.[duty]?.senior)
}

// Bartender and area manager are whole-evening duties now, same mechanism
// area_supervisor already used: one person's pick is really two
// shift_assignments rows (opening + closing), always touched together.
// This merges those two rows-per-shift lists into one list, one entry per
// distinct employee, carrying every row id that needs to move as a unit
// (normally 2, but tolerates 1 for data left over from before this
// became a whole-evening duty -- self-heals to 2 the next time that
// person is touched, since every add/swap always writes both rows).
export interface DutyPerson {
  employee_id: string
  assignmentIds: string[]
  // Which specific row is the opening one and which is the closing one --
  // needed to split a whole-evening pairing back into its two halves.
  // Undefined on whichever side the person isn't (yet, or anymore) on.
  openingAssignmentId?: string
  closingAssignmentId?: string
}

export function mergeDutyPeople(openingAssignments: ShiftAssignment[], closingAssignments: ShiftAssignment[]): DutyPerson[] {
  const order: string[] = []
  const byEmployee = new Map<string, DutyPerson>()
  function add(a: ShiftAssignment, side: 'opening' | 'closing') {
    if (!byEmployee.has(a.employee_id)) {
      byEmployee.set(a.employee_id, { employee_id: a.employee_id, assignmentIds: [] })
      order.push(a.employee_id)
    }
    const person = byEmployee.get(a.employee_id)!
    person.assignmentIds.push(a.id)
    if (side === 'opening') person.openingAssignmentId = a.id
    else person.closingAssignmentId = a.id
  }
  for (const a of openingAssignments) add(a, 'opening')
  for (const a of closingAssignments) add(a, 'closing')
  return order.map((employee_id) => byEmployee.get(employee_id)!)
}

export function Shifts() {
  return <AllocationsList />
}

export function ShiftsArchive() {
  return <ArchiveList />
}

// ---------------------------------------------------------------------
// Shared week data loading -- both the current/future list and the
// archive render the exact same WeekCard, just for a different range of
// weeks, so they share one loader instead of drifting apart.
// ---------------------------------------------------------------------

export function useShiftWeeksData({
  weeks,
  canManage,
  callEnsureUpcoming,
}: {
  weeks: string[]
  canManage: boolean
  callEnsureUpcoming: boolean
}) {
  const [shiftsByWeek, setShiftsByWeek] = useState<Map<string, WeekShifts>>(new Map())
  const [assignmentsByShift, setAssignmentsByShift] = useState<Map<string, ShiftAssignment[]>>(new Map())
  const [teamByWeek, setTeamByWeek] = useState<Map<string, string>>(new Map())
  const [shiftManagers, setShiftManagers] = useState<Employee[]>([])
  const [dutyEligible, setDutyEligible] = useState<Employee[]>([])
  const [areaSupervisorEligible, setAreaSupervisorEligible] = useState<Employee[]>([])
  const [supervisesAreaIds, setSupervisesAreaIds] = useState<Set<string>>(new Set())
  const [employeeNames, setEmployeeNames] = useState<Record<string, string>>({})
  const [shiftCounts, setShiftCounts] = useState<Record<string, ShiftCountInfo>>({})
  const [loaded, setLoaded] = useState(false)

  async function load() {
    if (weeks.length === 0) {
      setShiftsByWeek(new Map())
      setAssignmentsByShift(new Map())
      setTeamByWeek(new Map())
      setShiftManagers([])
      setDutyEligible([])
      setAreaSupervisorEligible([])
      setSupervisesAreaIds(new Set())
      setEmployeeNames({})
      setShiftCounts({})
      setLoaded(true)
      return
    }

    // Both manager-only server-side: bartenders can't provision shifts or
    // pick a bar manager, so skip these calls entirely for them instead of
    // firing requests RLS will just reject.
    if (callEnsureUpcoming && canManage) await supabase.rpc('ensure_upcoming_shifts')

    const [shiftsRes, teamRes, shiftManagersRes, rolesRes, employeesRes, countsRes] = await Promise.all([
      supabase
        .from('shifts_with_effective_status')
        .select('*')
        .gte('week_start', weeks[0])
        .lte('week_start', weeks[weeks.length - 1]),
      supabase
        .from('shift_manager_assignments')
        .select('week_start, employee_id')
        .gte('week_start', weeks[0])
        .lte('week_start', weeks[weeks.length - 1]),
      canManage ? supabase.rpc('list_shift_manager_employees') : Promise.resolve({ data: [] }),
      supabase.rpc('list_employee_roles'),
      supabase
        .from('employees')
        .select('id, full_name, is_senior_bartender, is_senior_area_manager, can_supervise_area')
        .order('full_name'),
      supabase.rpc('list_employee_shift_counts'),
    ])

    const shifts = (shiftsRes.data as Shift[]) ?? []
    const grouped = new Map<string, WeekShifts>()
    for (const shift of shifts) {
      const entry = grouped.get(shift.week_start) ?? {}
      const existing = entry[shift.shift_type as ShiftType]
      // A cancelled shift can coexist with a fresh non-cancelled one for the
      // same (week, type) -- the partial unique index only covers non-
      // cancelled rows. Always prefer the non-cancelled one regardless of
      // fetch order, so a stale cancelled duplicate never shadows the real
      // active shift.
      if (!existing || existing.status === 'cancelled') {
        entry[shift.shift_type as ShiftType] = shift
      }
      grouped.set(shift.week_start, entry)
    }
    setShiftsByWeek(grouped)

    setTeamByWeek(
      new Map(
        ((teamRes.data as { week_start: string; employee_id: string }[]) ?? []).map((r) => [
          r.week_start,
          r.employee_id,
        ]),
      ),
    )

    setShiftManagers((shiftManagersRes.data as Employee[]) ?? [])

    // Every real account role (administrator, shift_manager, bartender) can
    // cover either bartender or area-manager duty on a shift -- area_manager
    // isn't a holdable account role, just a duty like this one.
    const roleByEmployeeId = new Map(
      ((rolesRes.data as { employee_id: string; role: string | null }[]) ?? []).map((r) => [r.employee_id, r.role]),
    )
    const allEmployees =
      (employeesRes.data as (Employee & {
        is_senior_bartender: boolean
        is_senior_area_manager: boolean
        can_supervise_area: boolean
      })[]) ?? []
    setDutyEligible(allEmployees.filter((e) => roleByEmployeeId.get(e.id) !== undefined))
    // Admins can cover area-supervisor duty too, on top of the explicit
    // can_supervise_area allow-list.
    setAreaSupervisorEligible(
      allEmployees.filter((e) => e.can_supervise_area || roleByEmployeeId.get(e.id) === 'administrator'),
    )
    // The flag alone (not the admin fallback above) is what lets someone
    // manage area managers without a manager account role.
    setSupervisesAreaIds(new Set(allEmployees.filter((e) => e.can_supervise_area).map((e) => e.id)))

    const names: Record<string, string> = {}
    for (const emp of allEmployees) names[emp.id] = emp.full_name
    setEmployeeNames(names)

    const countByEmployeeId = new Map(
      (
        (countsRes.data as {
          employee_id: string
          bartender_count: number
          area_manager_count: number
          area_supervisor_count: number
          bar_manager_count: number
        }[]) ?? []
      ).map((r) => [r.employee_id, r]),
    )
    setShiftCounts(
      Object.fromEntries(
        allEmployees.map((emp) => {
          const counts = countByEmployeeId.get(emp.id)
          const bartenderCount = counts?.bartender_count ?? 0
          const areaManagerCount = counts?.area_manager_count ?? 0
          const areaSupervisorCount = counts?.area_supervisor_count ?? 0
          const barManagerCount = counts?.bar_manager_count ?? 0
          const info: ShiftCountInfo = {
            bartender: {
              count: bartenderCount,
              senior: emp.is_senior_bartender || bartenderCount >= SENIOR_SHIFT_THRESHOLD,
            },
            area_manager: {
              count: areaManagerCount,
              senior: emp.is_senior_area_manager || areaManagerCount >= SENIOR_SHIFT_THRESHOLD,
            },
            area_supervisor: {
              count: areaSupervisorCount,
              senior: areaSupervisorCount >= SENIOR_SHIFT_THRESHOLD,
            },
            bar_manager: {
              count: barManagerCount,
              senior: barManagerCount >= SENIOR_SHIFT_THRESHOLD,
            },
          }
          return [emp.id, info]
        }),
      ),
    )

    const shiftIds = shifts.map((s) => s.id)
    if (shiftIds.length > 0) {
      const { data: assignmentRows } = await supabase
        .from('shift_assignments')
        .select('*')
        .in('shift_id', shiftIds)
        .order('created_at')

      const byShift = new Map<string, ShiftAssignment[]>()
      for (const row of (assignmentRows as ShiftAssignment[]) ?? []) {
        byShift.set(row.shift_id, [...(byShift.get(row.shift_id) ?? []), row])
      }
      setAssignmentsByShift(byShift)
    } else {
      setAssignmentsByShift(new Map())
    }
    setLoaded(true)
  }

  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [weeks.join(','), canManage])

  return {
    shiftsByWeek,
    assignmentsByShift,
    teamByWeek,
    shiftManagers,
    dutyEligible,
    areaSupervisorEligible,
    supervisesAreaIds,
    employeeNames,
    shiftCounts,
    loaded,
    reload: load,
  }
}

// ---------------------------------------------------------------------
// Unified allocations view (current + future weeks)
// ---------------------------------------------------------------------

function AllocationsList() {
  const { appUser, effectiveRole } = useAppUserContext()
  const myEmployeeId = appUser.employee_id
  const [year, setYear] = useState(currentYear)

  const canManage = ROLES_MANAGING_SHIFTS.includes(effectiveRole)

  // weeks: the fetch range (includes the one-week lookback buffer).
  // visibleWeeks: what actually renders -- the lookback week only shows up
  // if it still has a shift waiting to be closed.
  const weeks = sundaysInYear(year)
    .map(toDateStr)
    .filter((w) => w >= EARLIEST_WEEK_START && w >= FETCH_FROM)

  const {
    shiftsByWeek,
    assignmentsByShift,
    teamByWeek,
    shiftManagers,
    dutyEligible,
    areaSupervisorEligible,
    employeeNames,
    shiftCounts,
    reload,
  } = useShiftWeeksData({ weeks, canManage, callEnsureUpcoming: true })

  // visibleWeeks: what actually renders -- the lookback week only shows up
  // if it still has a shift waiting to be closed.
  const visibleWeeks = weeks.filter((w) => w >= ARCHIVE_CUTOFF || weekNeedsClosing(shiftsByWeek.get(w) ?? {}))

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">משמרות</h1>
        {canManage && (
          <div className="flex gap-2">
            <Button asChild variant="outline">
              <Link to="/shifts-legacy/archive">ארכיון</Link>
            </Button>
            <Button asChild>
              <Link to="/shifts/new">משמרת חדשה</Link>
            </Button>
          </div>
        )}
      </div>

      <div className="flex items-center justify-between">
        <span className="text-muted-foreground text-sm">שבועות {year}</span>
        <select
          className={cn(selectClass, 'h-9 w-28 text-sm')}
          value={year}
          onChange={(e) => setYear(Number(e.target.value))}
        >
          {YEAR_OPTIONS.map((y) => (
            <option key={y} value={y}>
              {y}
            </option>
          ))}
        </select>
      </div>

      {visibleWeeks.length === 0 && <p className="text-muted-foreground text-sm">אין שבועות להצגה בשנה זו.</p>}

      {visibleWeeks.map((week) => (
        <WeekCard
          key={week}
          week={week}
          shifts={shiftsByWeek.get(week) ?? {}}
          assignmentsByShift={assignmentsByShift}
          shiftManagerId={teamByWeek.get(week) ?? null}
          shiftManagers={shiftManagers}
          dutyEligible={dutyEligible}
          areaSupervisorEligible={areaSupervisorEligible}
          employeeNames={employeeNames}
          shiftCounts={shiftCounts}
          myEmployeeId={myEmployeeId}
          viewerCanManage={canManage}
          isAdmin={effectiveRole === 'administrator'}
          isArchive={false}
          onSaved={reload}
        />
      ))}
    </div>
  )
}

function WeekCard({
  week,
  shifts,
  assignmentsByShift,
  shiftManagerId,
  shiftManagers,
  dutyEligible,
  areaSupervisorEligible,
  employeeNames,
  shiftCounts,
  myEmployeeId,
  viewerCanManage,
  isAdmin,
  isArchive,
  onSaved,
}: {
  week: string
  shifts: WeekShifts
  assignmentsByShift: Map<string, ShiftAssignment[]>
  shiftManagerId: string | null
  shiftManagers: Employee[]
  dutyEligible: Employee[]
  areaSupervisorEligible: Employee[]
  employeeNames: Record<string, string>
  shiftCounts: Record<string, ShiftCountInfo>
  myEmployeeId: string | null
  viewerCanManage: boolean
  isAdmin: boolean
  // Bartender became a whole-evening duty, so the opening/closing time
  // split header is redundant going forward (the duty row already shows
  // one combined time) -- only archived weeks, from before that change,
  // can have genuinely different bartenders per half worth distinguishing.
  isArchive: boolean
  onSaved: () => void
}) {
  const { appUser: cancelViewer } = useAppUserContext()
  const canCancelShifts = viewerCanManage && !!cancelViewer.can_cancel_shifts
  const [error, setError] = useState<string | null>(null)
  const { confirmAssign, dialogState, handleApprove, handleDecline } = useConfirmAssign()
  const { showInfo, infoState, handleClose } = useInfoDialog()

  // Existing assignments on a shift that's since been cancelled still show
  // (read-only-ish: removable, but not swappable/fillable) -- only the
  // "assign someone new" controls need the shift to be treated as absent.
  // Passed only into the assignment-control components, never into
  // ColumnHeader (which still needs the raw shift to show "מבוטלת").
  const activeOpening = shifts.opening && shifts.opening.status !== 'cancelled' ? shifts.opening : undefined
  const activeClosing = shifts.closing && shifts.closing.status !== 'cancelled' ? shifts.closing : undefined
  const weekFullyCancelled = !activeOpening && !activeClosing && !!(shifts.opening || shifts.closing)

  const openingId = shifts.opening?.id
  const closingId = shifts.closing?.id
  const openingAll = openingId ? (assignmentsByShift.get(openingId) ?? []) : []
  const closingAll = closingId ? (assignmentsByShift.get(closingId) ?? []) : []
  const openingBartenders = openingAll.filter((a) => a.assignment_role === 'bartender')
  const closingBartenders = closingAll.filter((a) => a.assignment_role === 'bartender')
  const openingAreaManagers = openingAll.filter((a) => a.assignment_role === 'area_manager')
  const closingAreaManagers = closingAll.filter((a) => a.assignment_role === 'area_manager')
  const openingAreaSupervisors = openingAll.filter((a) => a.assignment_role === 'area_supervisor')
  const closingAreaSupervisors = closingAll.filter((a) => a.assignment_role === 'area_supervisor')

  // Anyone already holding any duty on either of this week's shifts -- a
  // manager's picker excludes these from "add new" regardless of which
  // duty they're currently in, since one person can't hold two duties the
  // same night (the shift_assignments unique constraint would reject it).
  const weekTakenIds = new Set([...openingAll, ...closingAll].map((a) => a.employee_id))

  // required_staff_count is now one evening-wide number (ShiftForm keeps
  // both shift rows in sync), so either instance's value works here.
  const bartenderMax = activeOpening?.required_staff_count ?? activeClosing?.required_staff_count ?? 3

  const bartenderHoursLabel =
    activeOpening && activeClosing
      ? `${formatTime(activeOpening.start_time)}–${formatTime(activeClosing.end_time)}`
      : activeOpening
        ? `${formatTime(activeOpening.start_time)}–${formatTime(activeOpening.end_time)}`
        : activeClosing
          ? `${formatTime(activeClosing.start_time)}–${formatTime(activeClosing.end_time)}`
          : ''

  const dateLabel = shifts.opening?.start_time
    ? weekLabelFormatter.format(new Date(shifts.opening.start_time))
    : shifts.closing?.start_time
      ? weekLabelFormatter.format(new Date(shifts.closing.start_time))
      : weekLabelFormatter.format(shiftDateOfWeek(week))

  async function handleSetShiftManager(employeeId: string | null) {
    setError(null)
    const { error: rpcError } = await supabase.rpc('set_weekly_shift_manager', {
      p_week_start: week,
      p_employee_id: employeeId,
    })
    if (rpcError) {
      setError(rpcError.message)
      return
    }
    onSaved()
  }

  // Bartender and area manager are whole-evening duties: a pick always
  // touches both the week's shift instances at once, same mechanism as
  // handleSetAreaSupervisor below, generalized to more than one person.
  async function handleAssignDuty(employeeId: string, role: ShiftAssignmentRole) {
    setError(null)
    // Bartender is the only duty that can be split, leaving one side
    // already at capacity while the other still has room -- only insert
    // into the side(s) that actually have a free slot, instead of always
    // pairing both (which the capacity-checking RLS policy would reject
    // outright if either side were full).
    const shiftIds =
      role === 'bartender'
        ? [
            activeOpening && openingBartenders.length < bartenderMax ? activeOpening.id : null,
            activeClosing && closingBartenders.length < bartenderMax ? activeClosing.id : null,
          ].filter((id): id is string => !!id)
        : [openingId, closingId].filter((id): id is string => !!id)
    const rows = shiftIds.map((shift_id) => ({ shift_id, employee_id: employeeId, assignment_role: role }))
    if (rows.length === 0) return
    const { error: insertError } = await supabase.from('shift_assignments').insert(rows)
    if (insertError) {
      setError(friendlyAssignmentError(insertError))
      return
    }
    onSaved()
  }

  async function handleRemoveDuty(assignmentIds: string[]) {
    if (assignmentIds.length === 0) return
    setError(null)
    const { error: deleteError } = await supabase.from('shift_assignments').delete().in('id', assignmentIds)
    if (deleteError) {
      setError(friendlyAssignmentError(deleteError))
      return
    }
    onSaved()
  }

  async function handleSwapDuty(oldAssignmentIds: string[], newEmployeeId: string, role: ShiftAssignmentRole) {
    setError(null)
    if (oldAssignmentIds.length > 0) {
      const { error: deleteError } = await supabase.from('shift_assignments').delete().in('id', oldAssignmentIds)
      if (deleteError) {
        setError(friendlyAssignmentError(deleteError))
        return
      }
    }
    const rows = [openingId, closingId]
      .filter((id): id is string => !!id)
      .map((shift_id) => ({ shift_id, employee_id: newEmployeeId, assignment_role: role }))
    if (rows.length > 0) {
      const { error: insertError } = await supabase.from('shift_assignments').insert(rows)
      if (insertError) {
        setError(friendlyAssignmentError(insertError))
        return
      }
    }
    onSaved()
  }

  // Re-pairs a split bartender by inserting the row for their missing
  // side -- picking "themselves" back from their own row's edit select.
  async function handleUnifyDuty(employeeId: string, role: ShiftAssignmentRole, shiftId: string) {
    setError(null)
    const { error: insertError } = await supabase
      .from('shift_assignments')
      .insert({ shift_id: shiftId, employee_id: employeeId, assignment_role: role })
    if (insertError) {
      setError(friendlyAssignmentError(insertError))
      return
    }
    onSaved()
  }

  // A split bartender keeps only one shift instance's row -- this mirrors
  // handleSwapDuty but touches that single shift_id instead of pairing
  // both, for swapping who holds their one remaining side.
  async function handleSwapSingleDuty(
    oldAssignmentId: string,
    newEmployeeId: string,
    role: ShiftAssignmentRole,
    shiftId: string,
  ) {
    setError(null)
    const { error: deleteError } = await supabase.from('shift_assignments').delete().eq('id', oldAssignmentId)
    if (deleteError) {
      setError(friendlyAssignmentError(deleteError))
      return
    }
    const { error: insertError } = await supabase
      .from('shift_assignments')
      .insert({ shift_id: shiftId, employee_id: newEmployeeId, assignment_role: role })
    if (insertError) {
      setError(friendlyAssignmentError(insertError))
      return
    }
    onSaved()
  }

  // Area supervisor is one person for the whole night, like bar manager --
  // unlike bartender/area manager, it isn't stored as an independent pick
  // per shift-type. There's no week-level table for it (unlike bar
  // manager's shift_manager_assignments), so it's just the same
  // shift_assignments row inserted for both the opening and closing shift
  // at once, and always touched together.
  async function handleSetAreaSupervisor(employeeId: string | null) {
    setError(null)
    const existingIds = [openingAreaSupervisors[0]?.id, closingAreaSupervisors[0]?.id].filter(
      (id): id is string => !!id,
    )
    if (existingIds.length > 0) {
      const { error: deleteError } = await supabase.from('shift_assignments').delete().in('id', existingIds)
      if (deleteError) {
        setError(friendlyAssignmentError(deleteError))
        return
      }
    }
    if (employeeId) {
      const rows = [openingId, closingId]
        .filter((id): id is string => !!id)
        .map((shift_id) => ({ shift_id, employee_id: employeeId, assignment_role: 'area_supervisor' as const }))
      if (rows.length > 0) {
        const { error: insertError } = await supabase.from('shift_assignments').insert(rows)
        if (insertError) {
          setError(friendlyAssignmentError(insertError))
          return
        }
      }
    }
    onSaved()
  }

  // Matches shift_assignments_delete_self_future_week's RLS: a bartender
  // can only remove their own assignment for a strictly-future week, not
  // the current one.
  const canSelfRemove = week > toDateStr(activeWeekStart())

  // Same cancel action as ShiftDetail.tsx's "ביטול משמרת" (status ->
  // 'cancelled', reason required) -- there's no real row delete for
  // shifts, cancellation is the closest thing. Applied to the whole
  // week's pair at once rather than per opening/closing column, since
  // the night as a whole is what's being called off.
  const [showCancelForm, setShowCancelForm] = useState(false)
  const [cancelReason, setCancelReason] = useState('')
  const [cancelling, setCancelling] = useState(false)

  const cancellableShiftIds = [
    shifts.opening && shifts.opening.status !== 'cancelled' ? shifts.opening.id : null,
    shifts.closing && shifts.closing.status !== 'cancelled' ? shifts.closing.id : null,
  ].filter((v): v is string => !!v)

  const cancelledShiftIds = [
    shifts.opening?.status === 'cancelled' ? shifts.opening.id : null,
    shifts.closing?.status === 'cancelled' ? shifts.closing.id : null,
  ].filter((v): v is string => !!v)

  async function handleCancelWeek() {
    if (!cancelReason.trim()) return
    setCancelling(true)
    setError(null)
    const { error: cancelError } = await supabase
      .from('shifts')
      .update({ status: 'cancelled', cancellation_reason: cancelReason.trim() })
      .in('id', cancellableShiftIds)
    setCancelling(false)
    if (cancelError) {
      setError(cancelError.message)
      return
    }
    setShowCancelForm(false)
    setCancelReason('')
    onSaved()
  }

  // Undoing a cancellation is administrator-only (restore_cancelled_shifts
  // enforces this server-side too) -- a bar manager sees the same button,
  // disabled, with a tooltip explaining why.
  const [restoring, setRestoring] = useState(false)

  async function handleRestoreWeek() {
    if (!confirm('לשחזר את המשמרת?')) return
    setRestoring(true)
    setError(null)
    const { error: restoreError } = await supabase.rpc('restore_cancelled_shifts', {
      p_shift_ids: cancelledShiftIds,
    })
    setRestoring(false)
    if (restoreError) {
      setError(restoreError.message)
      return
    }
    onSaved()
  }

  return (
    <Card>
      <ConfirmAssignDialog state={dialogState} onApprove={handleApprove} onDecline={handleDecline} />
      <InfoDialog state={infoState} onClose={handleClose} />
      <CardHeader>
        <CardTitle className="text-base">{dateLabel}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {viewerCanManage && (
          <div className="bg-muted rounded-md p-2">
            <CombinedStatus
              opening={shifts.opening}
              closing={shifts.closing}
              openingBartenders={openingBartenders}
              closingBartenders={closingBartenders}
              openingAreaManagers={openingAreaManagers}
              closingAreaManagers={closingAreaManagers}
              shiftCounts={shiftCounts}
            />
          </div>
        )}

        <div className="bg-muted flex flex-col gap-3 rounded-md p-2">
          <BarManagerRow
            employeeId={shiftManagerId}
            employeeNames={employeeNames}
            shiftManagers={shiftManagers}
            shiftCounts={shiftCounts}
            myEmployeeId={myEmployeeId}
            readOnly={!viewerCanManage}
            canPickAnyone={isAdmin}
            disabled={weekFullyCancelled}
            dateLabel={dateLabel}
            confirmAssign={confirmAssign}
            onSet={handleSetShiftManager}
          />

          {isArchive && (
            <div className="grid grid-cols-[auto_1fr_1fr] items-center gap-x-2 gap-y-1 text-xs">
              <span />
              <ColumnHeader shift={shifts.opening} type="opening" />
              <ColumnHeader shift={shifts.closing} type="closing" />
            </div>
          )}

          <DutyRow
            label={`ברמנים/יות (עד ${bartenderMax})`}
            role="bartender"
            max={bartenderMax}
            openingShift={activeOpening}
            closingShift={activeClosing}
            openingAssignments={openingBartenders}
            closingAssignments={closingBartenders}
            eligible={dutyEligible}
            employeeNames={employeeNames}
            shiftCounts={shiftCounts}
            myEmployeeId={myEmployeeId}
            viewerCanManage={viewerCanManage}
            canSelfRemove={canSelfRemove}
            takenIds={weekTakenIds}
            dateLabel={dateLabel}
            hoursLabel={bartenderHoursLabel}
            confirmAssign={confirmAssign}
            showInfo={showInfo}
            onAssign={(employeeId) => handleAssignDuty(employeeId, 'bartender')}
            onRemove={handleRemoveDuty}
            onSwap={(oldIds, newId) => handleSwapDuty(oldIds, newId, 'bartender')}
            allowSplit
            onSplit={(closingAssignmentId) => handleRemoveDuty([closingAssignmentId])}
            onSwapSingle={(oldId, newId, shiftId) => handleSwapSingleDuty(oldId, newId, 'bartender', shiftId)}
            onUnify={(employeeId, shiftId) => handleUnifyDuty(employeeId, 'bartender', shiftId)}
            onAssignSingle={(employeeId, shiftId) => handleUnifyDuty(employeeId, 'bartender', shiftId)}
          />
        </div>

        <div className="bg-muted flex flex-col gap-3 rounded-md p-2">
          <AreaSupervisorRow
            openingAssignment={openingAreaSupervisors[0]}
            closingAssignment={closingAreaSupervisors[0]}
            eligible={areaSupervisorEligible}
            employeeNames={employeeNames}
            shiftCounts={shiftCounts}
            myEmployeeId={myEmployeeId}
            viewerCanManage={viewerCanManage}
            canSelfRemove={canSelfRemove}
            disabled={weekFullyCancelled}
            dateLabel={dateLabel}
            confirmAssign={confirmAssign}
            showInfo={showInfo}
            onSet={handleSetAreaSupervisor}
          />

          <DutyRow
            label="אחראי/ת מתחם (עד 2)"
            role="area_manager"
            max={2}
            openingShift={activeOpening}
            closingShift={activeClosing}
            openingAssignments={openingAreaManagers}
            closingAssignments={closingAreaManagers}
            eligible={dutyEligible}
            employeeNames={employeeNames}
            shiftCounts={shiftCounts}
            myEmployeeId={myEmployeeId}
            viewerCanManage={viewerCanManage}
            canSelfRemove={canSelfRemove}
            takenIds={weekTakenIds}
            dateLabel={dateLabel}
            hoursLabel={AREA_SUPERVISOR_HOURS}
            confirmAssign={confirmAssign}
            showInfo={showInfo}
            onAssign={(employeeId) => handleAssignDuty(employeeId, 'area_manager')}
            onRemove={handleRemoveDuty}
            onSwap={(oldIds, newId) => handleSwapDuty(oldIds, newId, 'area_manager')}
            onSwapSingle={(oldId, newId, shiftId) => handleSwapSingleDuty(oldId, newId, 'area_manager', shiftId)}
            onUnify={(employeeId, shiftId) => handleUnifyDuty(employeeId, 'area_manager', shiftId)}
            onAssignSingle={(employeeId, shiftId) => handleUnifyDuty(employeeId, 'area_manager', shiftId)}
          />
        </div>

        {viewerCanManage &&
          shifts.closing &&
          (shifts.closing.effective_status === 'active' ||
            shifts.closing.effective_status === 'waiting_for_closure' ||
            shifts.closing.effective_status === 'reopened') && (
            <div className="bg-muted rounded-md p-2">
              <Button asChild className="w-full">
                <Link to={`/shifts/${shifts.closing.id}/close`}>סגירת משמרת</Link>
              </Button>
            </div>
          )}

        {canCancelShifts && cancellableShiftIds.length > 0 && cancelledShiftIds.length === 0 && !showCancelForm && (
          <div className="bg-muted rounded-md p-2">
            <Button
              variant="destructive"
              className="w-full"
              onClick={() => setShowCancelForm(true)}
            >
              ביטול משמרת
            </Button>
          </div>
        )}

        {canCancelShifts && cancellableShiftIds.length > 0 && cancelledShiftIds.length === 0 && showCancelForm && (
          <div className="bg-muted flex flex-col gap-2 rounded-md p-2">
            <textarea
              className={cn(selectClass, 'min-h-16 text-xs')}
              placeholder="סיבת הביטול (חובה)"
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
            />
            <div className="flex gap-2">
              <Button
                variant="outline"
                className="flex-1"
                onClick={() => {
                  setShowCancelForm(false)
                  setCancelReason('')
                }}
              >
                חזרה
              </Button>
              <Button
                variant="destructive"
                className="flex-1"
                disabled={cancelling || !cancelReason.trim()}
                onClick={handleCancelWeek}
              >
                אישור ביטול
              </Button>
            </div>
          </div>
        )}

        {canCancelShifts && cancelledShiftIds.length > 0 && (
          <div className="bg-muted rounded-md p-2">
            <Button
              className="w-full bg-green-600 text-white hover:bg-green-700 disabled:bg-green-600/50"
              disabled={!isAdmin || restoring}
              title={isAdmin ? undefined : 'רק מנהל/ת מערכת יכול/ה לשחזר משמרת מבוטלת'}
              onClick={handleRestoreWeek}
            >
              שחזור משמרת
            </Button>
          </div>
        )}

        {error && <p className="text-destructive text-xs">{error}</p>}
      </CardContent>
    </Card>
  )
}

function ColumnHeader({ shift, type }: { shift?: Shift; type: ShiftType }) {
  if (!shift) {
    return <span className="text-muted-foreground">{shiftTypeLabel(type)}: לא נפתחה</span>
  }
  if (shift.status === 'cancelled') {
    return <span className="text-muted-foreground">{shiftTypeLabel(type)}: מבוטלת</span>
  }
  return (
    <span className="font-medium">
      {shiftTypeLabel(type)} {formatTime(shift.start_time)}–{formatTime(shift.end_time)}
    </span>
  )
}

// One combined status line for the whole week's shift pair, instead of a
// separate badge per shift-type. Prefers the closing shift's status (that's
// the one that determines whether the night is actually done), falling back
// to the opening shift if closing doesn't exist yet. Also surfaces
// understaffing that isn't captured by that status alone: too few bartenders
// (below required_staff_count) or no area manager at all for a shift-type
// that's still open.
function CombinedStatus({
  opening,
  closing,
  openingBartenders,
  closingBartenders,
  openingAreaManagers,
  closingAreaManagers,
  shiftCounts,
}: {
  opening?: Shift
  closing?: Shift
  openingBartenders: ShiftAssignment[]
  closingBartenders: ShiftAssignment[]
  openingAreaManagers: ShiftAssignment[]
  closingAreaManagers: ShiftAssignment[]
  shiftCounts: Record<string, ShiftCountInfo>
}) {
  const primary = closing ?? opening

  // Bartender and area manager are whole-evening duties now -- the same
  // people hold both shift instances, so a gap is checked once for the
  // evening instead of once per shift-type (the old per-instance loop
  // would otherwise print the same gap twice).
  const gaps: string[] = []
  const openForStaffing =
    !!primary && primary.status !== 'cancelled' && (primary.effective_status === 'published' || primary.effective_status === 'active')

  if (primary && openForStaffing) {
    const bartenders = mergeDutyPeople(openingBartenders, closingBartenders)
    const areaManagers = mergeDutyPeople(openingAreaManagers, closingAreaManagers)

    if (primary.required_staff_count !== null && bartenders.length < primary.required_staff_count) {
      gaps.push('תת-איוש ברמנים/יות')
    }
    if (areaManagers.length === 0) {
      gaps.push('אין אחראי/ת מתחם')
    }
    // At least one senior (2+ evenings worked) is expected per duty group,
    // not enforced -- same informational-only treatment as every other
    // gap here.
    if (bartenders.length > 0 && !hasSenior(bartenders, shiftCounts, 'bartender')) {
      gaps.push('אין ברמן/ית בכיר/ה')
    }
    if (areaManagers.length > 0 && !hasSenior(areaManagers, shiftCounts, 'area_manager')) {
      gaps.push('אין אחראי/ת מתחם בכיר/ה')
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span className="text-muted-foreground">סטטוס</span>
      {primary ? (
        <Link
          to={`/shifts/${primary.id}`}
          className={cn(
            'w-fit rounded-full px-2 py-0.5 font-medium hover:underline',
            effectiveStatusBadgeClass[primary.effective_status],
          )}
        >
          {effectiveStatusLabels[primary.effective_status]}
        </Link>
      ) : (
        <span className="text-muted-foreground">—</span>
      )}
      {gaps.map((g) => (
        <span key={g} className="text-amber-600 dark:text-amber-400">
          {g}
        </span>
      ))}
    </div>
  )
}

function BarManagerRow({
  employeeId,
  employeeNames,
  shiftManagers,
  shiftCounts,
  myEmployeeId,
  readOnly,
  canPickAnyone,
  disabled,
  dateLabel,
  confirmAssign,
  onSet,
}: {
  employeeId: string | null
  employeeNames: Record<string, string>
  shiftManagers: Employee[]
  shiftCounts: Record<string, ShiftCountInfo>
  myEmployeeId: string | null
  readOnly: boolean
  canPickAnyone: boolean
  disabled?: boolean
  dateLabel: string
  confirmAssign: (details: ConfirmAssignState) => Promise<boolean>
  onSet: (employeeId: string | null) => void
}) {
  const [editing, setEditing] = useState(false)
  const iAmEligible = !!myEmployeeId && shiftManagers.some((e) => e.id === myEmployeeId)

  // Bartenders/area-manager-duty viewers never touch this row -- read only.
  if (readOnly) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-md border p-2 text-sm">
        <span className="text-muted-foreground text-xs">מנהל/ת בר</span>
        <span>
          {employeeId
            ? nameWithCount(employeeNames[employeeId] ?? '—', shiftCounts, employeeId, 'bar_manager')
            : disabled
              ? 'מבוטל'
              : '— לא שובץ —'}
        </span>
      </div>
    )
  }

  // A bar manager (shift_manager) can only assign themselves -- no picking
  // or swapping someone else in, and no touching an existing assignment
  // (their own or anyone else's) once it's set.
  if (!canPickAnyone) {
    return (
      <div className="flex items-center gap-2 rounded-md border p-2 text-sm">
        <span className="text-muted-foreground text-xs">מנהל/ת בר</span>
        <div className="flex flex-1 items-center justify-center gap-2">
          {employeeId ? (
            <span>{nameWithCount(employeeNames[employeeId] ?? '—', shiftCounts, employeeId, 'bar_manager')}</span>
          ) : disabled ? (
            <span className="text-muted-foreground">מבוטל</span>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2 text-xs"
              disabled={!iAmEligible}
              onClick={async () => {
                if (!myEmployeeId) return
                const ok = await confirmAssign({
                  title: 'איזה כיף!',
                  action: 'assign',
                  dateLabel,
                  hoursLabel: AREA_SUPERVISOR_HOURS,
                  role: 'bar_manager',
                })
                if (!ok) return
                onSet(myEmployeeId)
              }}
            >
              שבץ אותי
            </Button>
          )}
        </div>
      </div>
    )
  }

  // Administrator: full picker -- fill an empty slot with anyone from the
  // admins/bar-managers list (not just self), or swap/remove once filled.
  return (
    <div className="flex items-center gap-2 rounded-md border p-2 text-sm">
      <span className="text-muted-foreground text-xs">מנהל/ת בר</span>
      <div className="flex flex-1 items-center justify-center gap-2">
        {!employeeId && disabled ? (
          <span className="text-muted-foreground">מבוטל</span>
        ) : editing ? (
          <select
            autoFocus
            className={cn(selectClass, 'h-8 max-w-48 text-sm')}
            defaultValue=""
            onBlur={() => setEditing(false)}
            onChange={(e) => {
              const v = e.target.value
              setEditing(false)
              if (v === '__remove__') onSet(null)
              else if (v) onSet(v)
            }}
          >
            <option value="">בחר מרשימה</option>
            {employeeId && <option value="__remove__">— הסרה —</option>}
            {shiftManagers
              .filter((e) => e.id !== employeeId)
              .map((e) => (
                <option key={e.id} value={e.id}>
                  {nameWithCount(e.full_name, shiftCounts, e.id, 'bar_manager')}
                </option>
              ))}
          </select>
        ) : employeeId ? (
          <button type="button" onClick={() => setEditing(true)} className="underline-offset-2 hover:underline">
            {nameWithCount(employeeNames[employeeId] ?? '—', shiftCounts, employeeId, 'bar_manager')}
          </button>
        ) : (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2 text-xs"
              disabled={!iAmEligible}
              onClick={() => myEmployeeId && onSet(myEmployeeId)}
            >
              שבץ אותי
            </Button>
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="text-muted-foreground text-xs underline-offset-2 hover:underline"
            >
              בחר מרשימה
            </button>
          </>
        )}
      </div>
    </div>
  )
}

// One person for the whole night (opening + closing together), like bar
// manager -- unlike area manager/bartender, not picked independently per
// shift-type. Backed by two shift_assignments rows (one per shift
// instance, same employee), always touched together via onSet.
function AreaSupervisorRow({
  openingAssignment,
  closingAssignment,
  eligible,
  employeeNames,
  shiftCounts,
  myEmployeeId,
  viewerCanManage,
  canSelfRemove,
  disabled,
  dateLabel,
  confirmAssign,
  showInfo,
  onSet,
}: {
  openingAssignment?: ShiftAssignment
  closingAssignment?: ShiftAssignment
  eligible: Employee[]
  employeeNames: Record<string, string>
  shiftCounts: Record<string, ShiftCountInfo>
  myEmployeeId: string | null
  viewerCanManage: boolean
  canSelfRemove: boolean
  disabled?: boolean
  dateLabel: string
  confirmAssign: (details: ConfirmAssignState) => Promise<boolean>
  showInfo: (details: InfoDialogState) => Promise<void>
  onSet: (employeeId: string | null) => void
}) {
  const [editing, setEditing] = useState(false)
  const employeeId = openingAssignment?.employee_id ?? closingAssignment?.employee_id ?? null
  const iAmEligible = !!myEmployeeId && eligible.some((e) => e.id === myEmployeeId)
  const isMine = !!employeeId && employeeId === myEmployeeId
  const name = employeeId ? nameWithCount(employeeNames[employeeId] ?? '—', shiftCounts, employeeId, 'area_supervisor') : null

  const label = (
    <span className="text-muted-foreground text-xs">מנהל/ת מתחם ({AREA_SUPERVISOR_HOURS})</span>
  )

  if (viewerCanManage) {
    return (
      <div className="flex items-center gap-2 rounded-md border p-2 text-sm">
        {label}
        <div className="flex flex-1 items-center justify-center gap-2">
          {!employeeId && disabled ? (
            <span className="text-muted-foreground">מבוטל</span>
          ) : editing ? (
            <select
              autoFocus
              className={cn(selectClass, 'h-8 max-w-48 text-sm')}
              defaultValue=""
              onBlur={() => setEditing(false)}
              onChange={(e) => {
                const v = e.target.value
                setEditing(false)
                if (v === '__remove__') onSet(null)
                else if (v) onSet(v)
              }}
            >
              <option value="">בחר מרשימה</option>
              {employeeId && <option value="__remove__">— הסרה —</option>}
              {eligible
                .filter((e) => e.id !== employeeId)
                .map((e) => (
                  <option key={e.id} value={e.id}>
                    {nameWithCount(e.full_name, shiftCounts, e.id, 'area_supervisor')}
                  </option>
                ))}
            </select>
          ) : employeeId ? (
            <button type="button" onClick={() => setEditing(true)} className="underline-offset-2 hover:underline">
              {name}
            </button>
          ) : (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2 text-xs"
                disabled={!iAmEligible}
                onClick={async () => {
                  if (!myEmployeeId) return
                  const ok = await confirmAssign({
                  title: 'איזה כיף!',
                  action: 'assign',
                    dateLabel,
                    hoursLabel: AREA_SUPERVISOR_HOURS,
                    role: 'area_supervisor',
                  })
                  if (!ok) return
                  onSet(myEmployeeId)
                }}
              >
                שבץ אותי
              </Button>
              <button
                type="button"
                onClick={() => setEditing(true)}
                className="text-muted-foreground text-xs underline-offset-2 hover:underline"
              >
                בחר מרשימה
              </button>
            </>
          )}
        </div>
      </div>
    )
  }

  // Self-service viewer: can view whoever's on it, self-associate if
  // eligible and empty, or manage their own pick (remove/replacement
  // request) -- same as the bartender/area-manager self-service columns.
  return (
    <div className="flex items-center gap-2 rounded-md border p-2 text-sm">
      {label}
      <div className="flex flex-1 items-center justify-center gap-2">
        {employeeId && !isMine && <span className="truncate">{name}</span>}

        {isMine && (
          <div className="flex items-center gap-2 rounded-md bg-green-50 px-2 py-1 dark:bg-green-950/40">
            <span className="truncate text-sm font-medium text-green-800 dark:text-green-300">{name}</span>
            <button
              type="button"
              onClick={async () => {
                if (canSelfRemove) {
                  const ok = await confirmAssign({
                    title: 'איזה באסה! לא מסתדר?',
                    action: 'remove',
                    dateLabel,
                    hoursLabel: AREA_SUPERVISOR_HOURS,
                    role: 'area_supervisor',
                  })
                  if (!ok) return
                  onSet(null)
                } else {
                  showInfo({
                    title: 'איזה באסה! לא מסתדר?',
                    body: 'לא ניתן לבטל משמרת בסמיכות למועד המשמרת. אנא צור/י קשר עם מנהל הבר של המשמרת.',
                  })
                }
              }}
              className="text-destructive text-xs underline-offset-2 hover:underline"
            >
              ביטול
            </button>
          </div>
        )}

        {!employeeId && disabled && <span className="text-muted-foreground">מבוטל</span>}

        {!employeeId && !disabled && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 px-2 text-xs"
            disabled={!iAmEligible}
            onClick={async () => {
              if (!myEmployeeId) return
              const ok = await confirmAssign({
                  title: 'איזה כיף!',
                  action: 'assign',
                dateLabel,
                hoursLabel: AREA_SUPERVISOR_HOURS,
                role: 'area_supervisor',
              })
              if (!ok) return
              onSet(myEmployeeId)
            }}
          >
            שבץ אותי
          </Button>
        )}
      </div>
    </div>
  )
}

// Bartender and area manager are whole-evening duties: one list of up to
// `max` people, each a pick that covers both the week's shift instances
// at once (same one-row-per-shift-but-one-pick mechanics as
// AreaSupervisorRow above, generalized past a single slot). One
// component handles both audiences, same split as AreaSupervisorRow:
// manager gets full edit rights (fill/swap/remove anyone) via
// DutySlotCell, self-service gets a read-only list of everyone else plus
// their own self-associate/remove control.
function DutyRow({
  label,
  role,
  max,
  openingShift,
  closingShift,
  openingAssignments,
  closingAssignments,
  eligible,
  employeeNames,
  shiftCounts,
  myEmployeeId,
  viewerCanManage,
  canSelfRemove,
  takenIds,
  dateLabel,
  hoursLabel,
  confirmAssign,
  showInfo,
  onAssign,
  onRemove,
  onSwap,
  allowSplit,
  onSplit,
  onSwapSingle,
  onUnify,
  onAssignSingle,
}: {
  label: string
  role: ShiftAssignmentRole
  max: number
  openingShift?: Shift
  closingShift?: Shift
  openingAssignments: ShiftAssignment[]
  closingAssignments: ShiftAssignment[]
  eligible: Employee[]
  employeeNames: Record<string, string>
  shiftCounts: Record<string, ShiftCountInfo>
  myEmployeeId: string | null
  viewerCanManage: boolean
  canSelfRemove: boolean
  takenIds: Set<string>
  dateLabel: string
  hoursLabel: string
  confirmAssign: (details: ConfirmAssignState) => Promise<boolean>
  showInfo: (details: InfoDialogState) => Promise<void>
  onAssign: (employeeId: string) => void
  onRemove: (assignmentIds: string[]) => void
  onSwap: (oldAssignmentIds: string[], newEmployeeId: string) => void
  // Lets a bar manager/admin split one person's whole-evening pairing back
  // into separate opening/closing (keeping them on opening, freeing up
  // closing for someone else) -- bartender duty only, see Shifts.tsx's
  // bartender DutyRow call site.
  allowSplit?: boolean
  onSplit?: (closingAssignmentId: string) => void
  onSwapSingle?: (oldAssignmentId: string, newEmployeeId: string, shiftId: string) => void
  onUnify?: (employeeId: string, shiftId: string) => void
  onAssignSingle?: (employeeId: string, shiftId: string) => void
}) {
  const people = mergeDutyPeople(openingAssignments, closingAssignments)
  const iAmEligible = !!myEmployeeId && eligible.some((e) => e.id === myEmployeeId)
  const anyShiftId = openingShift?.id ?? closingShift?.id

  async function associateMe() {
    if (!myEmployeeId) return
    const ok = await confirmAssign({
      title: 'איזה כיף!',
      action: 'assign',
      dateLabel,
      hoursLabel,
      role,
    })
    if (!ok) return
    onAssign(myEmployeeId)
  }

  if (viewerCanManage) {
    // Both halves of the evening have to actually exist for "partial" to
    // mean a split -- if one side is simply absent this week, everyone
    // only ever has an id for the side that exists, which isn't a split.
    const bothShiftsActive = !!openingShift && !!closingShift
    const fullyPaired = bothShiftsActive
      ? people.filter((p) => p.openingAssignmentId && p.closingAssignmentId)
      : people
    const openingOnly = bothShiftsActive ? people.filter((p) => p.openingAssignmentId && !p.closingAssignmentId) : []
    const closingOnly = bothShiftsActive ? people.filter((p) => !p.openingAssignmentId && p.closingAssignmentId) : []
    // Real assignments can outnumber max (e.g. real pre-existing bookings),
    // so every actual person always gets shown; only the number of *extra*
    // empty "add someone new" slots stays capped at max.
    const extraSlotCount = Math.max(0, Math.max(max, people.length) - people.length)

    return (
      <div className="flex flex-col gap-1">
        <span className="text-muted-foreground text-xs">
          {label} {hoursLabel}
        </span>

        {fullyPaired.map((person) => (
          <div key={person.employee_id} className="flex items-center gap-1">
            <DutySlotCell
              person={person}
              isNext={false}
              iAmFree={false}
              employeeNames={employeeNames}
              shiftCounts={shiftCounts}
              duty={role}
              eligible={eligible}
              takenIds={takenIds}
              onAssociateMe={associateMe}
              onPick={() => {}}
              onSwap={(newId) => onSwap(person.assignmentIds, newId)}
              onRemove={() => onRemove(person.assignmentIds)}
            />
            {allowSplit && bothShiftsActive && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-6 shrink-0 px-2 text-[11px]"
                onClick={() => onSplit?.(person.closingAssignmentId!)}
              >
                פיצול
              </Button>
            )}
          </div>
        ))}

        {/* Split people are shown paired side by side -- opening-only
            against closing-only -- so it's clear at a glance who's
            actually sharing the evening with whom, instead of each
            looking like an unrelated lone booking. */}
        {(openingOnly.length > 0 || closingOnly.length > 0) && (
          <div className="rounded-md border border-dashed p-1">
            <div className="grid grid-cols-2 gap-x-2 gap-y-1">
              <span className="text-muted-foreground text-[10px]">
                פתיחה {formatTime(openingShift!.start_time)}–{formatTime(openingShift!.end_time)}
              </span>
              <span className="text-muted-foreground text-[10px]">
                סגירה {formatTime(closingShift!.start_time)}–{formatTime(closingShift!.end_time)}
              </span>
              {Array.from({ length: Math.max(openingOnly.length, closingOnly.length) }, (_, i) => i).map((i) => {
                const openingPerson = openingOnly[i]
                const closingPerson = closingOnly[i]
                return (
                  <PartialDutyCellPair
                    key={i}
                    openingPerson={openingPerson}
                    closingPerson={closingPerson}
                    openingShift={openingShift!}
                    closingShift={closingShift!}
                    employeeNames={employeeNames}
                    shiftCounts={shiftCounts}
                    duty={role}
                    eligible={eligible}
                    takenIds={takenIds}
                    onAssociateMe={associateMe}
                    onSwapSingle={onSwapSingle}
                    onAssignSingle={onAssignSingle}
                    onUnify={onUnify}
                    onRemove={onRemove}
                  />
                )
              })}
            </div>
          </div>
        )}

        {Array.from({ length: extraSlotCount }, (_, i) => i).map((i) => (
          <DutySlotCell
            key={`new-${i}`}
            person={undefined}
            isNext={!!anyShiftId}
            iAmFree={iAmEligible && !!myEmployeeId && !takenIds.has(myEmployeeId)}
            employeeNames={employeeNames}
            shiftCounts={shiftCounts}
            duty={role}
            eligible={eligible}
            takenIds={takenIds}
            onAssociateMe={associateMe}
            onPick={(id) => onAssign(id)}
            onSwap={() => {}}
            onRemove={() => {}}
          />
        ))}
      </div>
    )
  }

  // Self-service viewer: read-only list of who else is on it, plus a
  // single control reflecting the viewer's own status -- "שבץ אותי" if
  // not on it (and there's room), or their own remove action if they are
  // (a confirm popup for a future week, an explanatory info popup for the
  // current one). No per-slot picking, no swapping other people.
  const mine = people.find((p) => p.employee_id === myEmployeeId)
  const others = people.filter((p) => p.employee_id !== myEmployeeId)

  return (
    <div className="flex flex-col gap-1">
      <span className="text-muted-foreground text-xs">
        {label} {hoursLabel}
      </span>
      {others.length > 0 && (
        <span className="text-xs">
          {others
            .map((p) => nameWithCount(employeeNames[p.employee_id] ?? '—', shiftCounts, p.employee_id, role))
            .join(', ')}
        </span>
      )}
      {others.length === 0 && !mine && <span className="text-muted-foreground text-xs">אין עדיין</span>}

      {mine && (
        <div className="flex items-center gap-2 rounded-md bg-green-50 px-2 py-1 dark:bg-green-950/40">
          <span className="truncate text-sm font-medium text-green-800 dark:text-green-300">
            {nameWithCount(employeeNames[mine.employee_id] ?? '—', shiftCounts, mine.employee_id, role)}
          </span>
          <button
            type="button"
            onClick={async () => {
              if (canSelfRemove) {
                const ok = await confirmAssign({
                  title: 'איזה באסה! לא מסתדר?',
                  action: 'remove',
                  dateLabel,
                  hoursLabel,
                  role,
                })
                if (!ok) return
                onRemove(mine.assignmentIds)
              } else {
                showInfo({
                  title: 'איזה באסה! לא מסתדר?',
                  body: 'לא ניתן לבטל משמרת בסמיכות למועד המשמרת. אנא צור/י קשר עם מנהל הבר של המשמרת.',
                })
              }
            }}
            className="text-destructive text-xs underline-offset-2 hover:underline"
          >
            ביטול
          </button>
        </div>
      )}

      {!mine && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-6 w-fit px-2 text-[11px]"
          disabled={!iAmEligible || !myEmployeeId || people.length >= max || !anyShiftId}
          onClick={associateMe}
        >
          שבץ אותי
        </Button>
      )}
    </div>
  )
}

// One row of the split-pairing box: whoever's on opening next to whoever's
// on closing, so two different split people who happen to cover each
// other's gap read as a pair sharing the evening, not two unrelated lone
// bookings. Either side can be empty (a still-open slot) independently.
function PartialDutyCellPair({
  openingPerson,
  closingPerson,
  openingShift,
  closingShift,
  employeeNames,
  shiftCounts,
  duty,
  eligible,
  takenIds,
  onAssociateMe,
  onSwapSingle,
  onAssignSingle,
  onUnify,
  onRemove,
}: {
  openingPerson?: DutyPerson
  closingPerson?: DutyPerson
  openingShift: Shift
  closingShift: Shift
  employeeNames: Record<string, string>
  shiftCounts: Record<string, ShiftCountInfo>
  duty: Duty
  eligible: Employee[]
  takenIds: Set<string>
  onAssociateMe: () => void
  onSwapSingle?: (oldAssignmentId: string, newEmployeeId: string, shiftId: string) => void
  onAssignSingle?: (employeeId: string, shiftId: string) => void
  onUnify?: (employeeId: string, shiftId: string) => void
  onRemove: (assignmentIds: string[]) => void
}) {
  function cell(person: DutyPerson | undefined, shift: Shift, otherShift: Shift, pairedWith?: DutyPerson) {
    // This row's other column already holds someone -- let them be picked
    // (or swapped in) here too, whether that's re-pairing/unifying them
    // via their own cell or directly replacing whoever's on this side,
    // in one action instead of remove-then-pick. Anyone ELSE stays
    // excluded as usual.
    const cellTakenIds = pairedWith ? new Set(takenIds) : takenIds
    if (pairedWith) cellTakenIds.delete(pairedWith.employee_id)

    if (person) {
      const occupiedId = (person.openingAssignmentId ?? person.closingAssignmentId)!
      return (
        <DutySlotCell
          person={{ employee_id: person.employee_id, assignmentIds: [occupiedId] }}
          isNext={false}
          iAmFree={false}
          employeeNames={employeeNames}
          shiftCounts={shiftCounts}
          duty={duty}
          eligible={eligible}
          takenIds={cellTakenIds}
          onAssociateMe={onAssociateMe}
          onPick={() => {}}
          onSwap={(newId) => onSwapSingle?.(occupiedId, newId, shift.id)}
          onRemove={() => onRemove([occupiedId])}
          onUnify={() => onUnify?.(person.employee_id, otherShift.id)}
        />
      )
    }
    return (
      <DutySlotCell
        person={undefined}
        isNext={true}
        iAmFree={false}
        employeeNames={employeeNames}
        shiftCounts={shiftCounts}
        duty={duty}
        eligible={eligible}
        takenIds={cellTakenIds}
        onAssociateMe={onAssociateMe}
        onPick={(id) => onAssignSingle?.(id, shift.id)}
        onSwap={() => {}}
        onRemove={() => {}}
      />
    )
  }

  return (
    <>
      {cell(openingPerson, openingShift, closingShift, closingPerson)}
      {cell(closingPerson, closingShift, openingShift, openingPerson)}
    </>
  )
}

function DutySlotCell({
  person,
  isNext,
  iAmFree,
  employeeNames,
  shiftCounts,
  duty,
  eligible,
  takenIds,
  onAssociateMe,
  onPick,
  onSwap,
  onRemove,
  onUnify,
}: {
  person?: DutyPerson
  isNext: boolean
  iAmFree: boolean
  employeeNames: Record<string, string>
  shiftCounts: Record<string, ShiftCountInfo>
  duty: Duty
  eligible: Employee[]
  takenIds: Set<string>
  onAssociateMe: () => void
  onPick: (employeeId: string) => void
  onSwap: (newEmployeeId: string) => void
  onRemove: () => void
  // When set, this cell represents a split person's one remaining side --
  // re-selecting their own name re-pairs them (inserts the missing side)
  // instead of being a disabled placeholder.
  onUnify?: () => void
}) {
  const [editing, setEditing] = useState(false)

  if (person) {
    if (editing) {
      return (
        <select
          autoFocus
          className={cn(selectClass, 'text-[11px]')}
          defaultValue=""
          onBlur={() => setEditing(false)}
          onChange={(e) => {
            const v = e.target.value
            setEditing(false)
            if (v === '__remove__') onRemove()
            else if (v === '__unify__') onUnify?.()
            else if (v) onSwap(v)
          }}
        >
          <option value={onUnify ? '__unify__' : ''} disabled={!onUnify}>
            {nameWithCount(employeeNames[person.employee_id] ?? '—', shiftCounts, person.employee_id, duty)}
          </option>
          <option value="__remove__">— הסרה —</option>
          {eligible
            .filter((e) => e.id === person.employee_id || !takenIds.has(e.id))
            .filter((e) => e.id !== person.employee_id)
            .map((e) => (
              <option key={e.id} value={e.id}>
                {nameWithCount(e.full_name, shiftCounts, e.id, duty)}
              </option>
            ))}
        </select>
      )
    }
    return (
      <button
        type="button"
        onClick={() => setEditing(true)}
        className="truncate text-start text-xs underline-offset-2 hover:underline"
      >
        {nameWithCount(employeeNames[person.employee_id] ?? '—', shiftCounts, person.employee_id, duty)}
      </button>
    )
  }

  if (!isNext) return null

  if (editing) {
    return (
      <select
        autoFocus
        className={cn(selectClass, 'text-[11px]')}
        defaultValue=""
        onBlur={() => setEditing(false)}
        onChange={(e) => {
          const v = e.target.value
          setEditing(false)
          if (v) onPick(v)
        }}
      >
        <option value="">בחר/י…</option>
        {eligible
          .filter((e) => !takenIds.has(e.id))
          .map((e) => (
            <option key={e.id} value={e.id}>
              {nameWithCount(e.full_name, shiftCounts, e.id, duty)}
            </option>
          ))}
      </select>
    )
  }

  return (
    <div className="flex items-center gap-1">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-6 px-2 text-[11px]"
        disabled={!iAmFree}
        onClick={onAssociateMe}
      >
        שבץ אותי
      </Button>
      <button
        type="button"
        onClick={() => setEditing(true)}
        className="text-muted-foreground text-[11px] underline-offset-2 hover:underline"
      >
        בחר/י…
      </button>
    </div>
  )
}

// ---------------------------------------------------------------------
// Archive (read-only, unchanged behavior)
// ---------------------------------------------------------------------

// Same per-week card as the current/future list above (status, bar
// manager, area supervisor + area managers, bartenders) -- the only
// difference is the week range: strictly before ARCHIVE_CUTOFF, and no
// ensure_upcoming_shifts call since archived weeks never need new shifts
// provisioned.
function ArchiveList() {
  const { appUser, effectiveRole } = useAppUserContext()
  const myEmployeeId = appUser.employee_id
  const [year, setYear] = useState(currentYear)

  const canManage = ROLES_MANAGING_SHIFTS.includes(effectiveRole)

  const weeks = sundaysInYear(year)
    .map(toDateStr)
    .filter((w) => w >= EARLIEST_WEEK_START && w < ARCHIVE_CUTOFF)

  const {
    shiftsByWeek,
    assignmentsByShift,
    teamByWeek,
    shiftManagers,
    dutyEligible,
    areaSupervisorEligible,
    employeeNames,
    shiftCounts,
    reload,
  } = useShiftWeeksData({ weeks, canManage, callEnsureUpcoming: false })

  // The lookback week (the one at FETCH_FROM) is shared with the
  // current/future list -- it's shown there too as long as it still needs
  // closing, so it must not also show here or it'd appear in both places.
  // Older weeks always show, even if somehow still unclosed, so a
  // long-forgotten shift doesn't vanish from the UI entirely. Newest
  // completed week first -- most recently moved to the archive on top.
  const visibleWeeks = weeks
    .filter((w) => w < FETCH_FROM || !weekNeedsClosing(shiftsByWeek.get(w) ?? {}))
    .slice()
    .reverse()

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">ארכיון משמרות</h1>
        <Button asChild variant="outline">
          <Link to="/shifts-legacy">חזרה למשמרות</Link>
        </Button>
      </div>

      <div className="flex items-center justify-between">
        <span className="text-muted-foreground text-sm">שבועות {year}</span>
        <select
          className={cn(selectClass, 'h-9 w-28 text-sm')}
          value={year}
          onChange={(e) => setYear(Number(e.target.value))}
        >
          {YEAR_OPTIONS.map((y) => (
            <option key={y} value={y}>
              {y}
            </option>
          ))}
        </select>
      </div>

      {visibleWeeks.length === 0 && <p className="text-muted-foreground text-sm">אין שבועות להצגה בשנה זו.</p>}

      {visibleWeeks.map((week) => (
        <WeekCard
          key={week}
          week={week}
          shifts={shiftsByWeek.get(week) ?? {}}
          assignmentsByShift={assignmentsByShift}
          shiftManagerId={teamByWeek.get(week) ?? null}
          shiftManagers={shiftManagers}
          dutyEligible={dutyEligible}
          areaSupervisorEligible={areaSupervisorEligible}
          employeeNames={employeeNames}
          shiftCounts={shiftCounts}
          myEmployeeId={myEmployeeId}
          viewerCanManage={canManage}
          isAdmin={effectiveRole === 'administrator'}
          isArchive={true}
          onSaved={reload}
        />
      ))}
    </div>
  )
}
