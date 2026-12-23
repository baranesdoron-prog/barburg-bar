import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import {
  Calendar,
  Minus,
  Plus,
  Clock,
  Martini,
  Beer,
  ShieldCheck,
  Users,
  Phone,
  ChevronLeft,
  Lock,
  RotateCcw,
  RefreshCw,
  type LucideIcon,
} from 'lucide-react'

import { supabase } from '@/lib/supabase'
import { C } from '@/lib/designTokens'
import { useAppUserContext } from '@/lib/outletContext'
import { ROLES_MANAGING_SHIFTS } from '@/lib/roleLabels'
import { effectiveStatusLabels, shiftAssignmentRoleLabels } from '@/lib/shiftLabels'
import {
  sundaysInYear,
  EARLIEST_WEEK_START,
  YEAR_OPTIONS,
  toDateStr,
  activeWeekStart,
  shiftDateOfWeek,
  weekLabelFormatter,
} from '@/lib/weeklyChecklist'
import { formatTime, cn } from '@/lib/utils'
import {
  useShiftWeeksData,
  mergeDutyPeople,
  friendlyAssignmentError,
  type Duty,
  ARCHIVE_CUTOFF,
  weekNeedsClosing,
  AREA_SUPERVISOR_HOURS,
  type WeekShifts,
  type ShiftCountInfo,
  type DutyPerson,
  type Employee,
} from '@/pages/Shifts'
import { useConfirmAssign, type ConfirmAssignState } from '@/hooks/useConfirmAssign'
import { ConfirmAssignDialog } from '@/components/ConfirmAssignDialog'
import { useInfoDialog, type InfoDialogState } from '@/hooks/useInfoDialog'
import { InfoDialog } from '@/components/InfoDialog'
import { TeamReminderSheet } from '@/components/TeamReminder'
import { WHATSAPP_GREEN, WHATSAPP_TEXT, WhatsAppIcon } from '@/components/WhatsAppOrderSheet'
import { SHIFTS_LEGACY_ACCESS_USER_IDS } from '@/lib/shiftsLegacyAccess'
import type { Shift, ShiftAssignment, ShiftAssignmentRole, EffectiveShiftStatus } from '@/lib/types'

const currentYear = new Date().getFullYear()

const pickerSelectClass = 'h-8 max-w-[65%] rounded-lg border px-2 text-xs font-semibold outline-none'
const pickerSelectStyle = { borderColor: C.border, background: C.card, color: C.text }

// Plain name, plus a star for whoever's already senior in that duty -- no
// "(shift count)" number, unlike the real /shifts page.
function nameWithStar(name: string, shiftCounts: Record<string, ShiftCountInfo>, employeeId: string, duty: Duty) {
  const senior = shiftCounts[employeeId]?.[duty]?.senior
  return senior ? `${name} ⭐` : name
}

// What each person already does on the evening being shown, so a picker can
// list someone who holds another duty (with that duty next to their name)
// and offer to move them, instead of failing on the one-duty-per-evening rule.
const EveningRolesContext = createContext<Map<string, ShiftAssignmentRole>>(new Map())

function useOtherRole(duty: Duty) {
  const roles = useContext(EveningRolesContext)
  return (employeeId: string) => {
    const role = roles.get(employeeId)
    return role && role !== duty ? role : undefined
  }
}

function pickerLabel(name: string, otherRole: ShiftAssignmentRole | undefined) {
  return otherRole ? `${name} · ${shiftAssignmentRoleLabels[otherRole]} בערב הזה` : name
}

function hasSenior(people: { employee_id: string }[], shiftCounts: Record<string, ShiftCountInfo>, duty: Duty) {
  return people.some((p) => shiftCounts[p.employee_id]?.[duty]?.senior)
}

function statusTone(status: EffectiveShiftStatus): { bg: string; fg: string } {
  if (status === 'cancelled') return { bg: C.errorBg, fg: C.error }
  if (status === 'waiting_for_closure' || status === 'reopened') return { bg: C.warningBg, fg: C.warning }
  if (status === 'active') return { bg: C.infoBg, fg: C.info }
  if (status === 'completed' || status === 'draft') return { bg: C.subtleBg, fg: C.textMuted }
  return { bg: C.successBg, fg: C.success } // published
}

function PhoneLine({ phone, compact }: { phone: string | undefined; compact: boolean }) {
  if (!phone) return null
  // Phones are stored as +972XXYYYYYYY (see the phone-normalization
  // migration) -- wa.me wants just the digits, no leading +.
  const whatsappHref = `https://wa.me/${phone.replace(/\D/g, '')}`
  return (
    <a
      href={whatsappHref}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
      className="flex items-center gap-1 underline-offset-2 hover:underline"
      style={{ color: C.textSecondary }}
    >
      <Phone className="size-3.5 shrink-0" />
      <span className={compact ? 'text-xs' : 'text-sm'} dir="ltr">
        {phone}
      </span>
    </a>
  )
}

function AssociateMeButton({
  compact,
  disabled,
  onClick,
}: {
  compact: boolean
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'w-fit rounded-xl px-3 font-semibold text-white disabled:opacity-40',
        compact ? 'h-8 text-xs' : 'h-9 text-sm',
      )}
      style={{ background: C.primary }}
    >
      שבץ אותי
    </button>
  )
}

function MineRow({
  name,
  phone,
  compact,
  onCancel,
}: {
  name: string
  phone: string | undefined
  compact: boolean
  onCancel: () => void
}) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-xl px-2.5 py-2" style={{ background: C.successBg }}>
      <div className="min-w-0">
        <p className={cn('truncate font-semibold', compact ? 'text-sm' : 'text-base')} style={{ color: C.success }}>
          {name}
        </p>
        <PhoneLine phone={phone} compact={compact} />
      </div>
      <button
        type="button"
        onClick={onCancel}
        className="shrink-0 text-xs font-semibold underline-offset-2 hover:underline"
        style={{ color: C.error }}
      >
        ביטול
      </button>
    </div>
  )
}

// Name with the phone right under it.
function PersonInfo({ name, phone, compact }: { name: string; phone: string | undefined; compact: boolean }) {
  return (
    <div className="min-w-0 flex-1">
      <p className={cn('truncate leading-tight font-medium', compact ? 'text-sm' : 'text-base')} style={{ color: C.text }}>
        {name}
      </p>
      <PhoneLine phone={phone} compact={compact} />
    </div>
  )
}

// Swap (circling arrows, opens the employee list) and remove (red minus,
// asks first) next to an assigned person, for whoever manages assignments.
function SlotActions({ name, onSwap, onRemove }: { name: string; onSwap: () => void; onRemove: () => void }) {
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      <button
        type="button"
        aria-label={`החלפת ${name}`}
        title="החלפה"
        onClick={onSwap}
        className="flex size-9 items-center justify-center rounded-full"
        style={{ background: '#E3EDF7', color: '#1F4E79' }}
      >
        <RefreshCw className="size-[18px]" strokeWidth={2.4} />
      </button>
      <button
        type="button"
        aria-label={`הסרת ${name} מהמשמרת`}
        title="הסרה מהמשמרת"
        onClick={onRemove}
        className="flex size-9 items-center justify-center rounded-full"
        style={{ background: C.errorBg, color: C.error }}
      >
        <Minus className="size-5" strokeWidth={3} />
      </button>
    </div>
  )
}

// Click a filled name to turn it into a restyled <select> offering swap /
// remove / (bartender-only) unify -- same interaction and option-filtering
// as the real page's DutySlotCell, just reskinned to the card design.
function EditableDutyName({
  name,
  phone,
  compact,
  eligible,
  takenIds,
  shiftCounts,
  duty,
  currentEmployeeId,
  onSwap,
  onRemove,
  onUnify,
  confirmRemove,
  stacked = false,
}: {
  name: string
  phone: string | undefined
  compact: boolean
  eligible: Employee[]
  takenIds: Set<string>
  shiftCounts: Record<string, ShiftCountInfo>
  duty: Duty
  currentEmployeeId: string
  onSwap: (newEmployeeId: string) => void
  onRemove: () => void
  onUnify?: () => void
  // Asks "להסיר את … מהמשמרת?" before onRemove.
  confirmRemove: () => Promise<boolean>
  // Half-width cells (split evenings): buttons go under the name.
  stacked?: boolean
}) {
  const [editing, setEditing] = useState(false)
  const otherRole = useOtherRole(duty)

  async function remove() {
    if (await confirmRemove()) onRemove()
  }

  if (editing) {
    return (
      <select
        autoFocus
        className={pickerSelectClass}
        style={pickerSelectStyle}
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
        <option value="">החלפה ב…</option>
        {onUnify && <option value="__unify__">{name}: כל הערב</option>}
        {eligible
          .filter((e) => e.id === currentEmployeeId || !takenIds.has(e.id) || !!otherRole(e.id))
          .filter((e) => e.id !== currentEmployeeId)
          .map((e) => (
            <option key={e.id} value={e.id}>
              {pickerLabel(nameWithStar(e.full_name, shiftCounts, e.id, duty), otherRole(e.id))}
            </option>
          ))}
      </select>
    )
  }

  return (
    <div className={cn('flex min-w-0 flex-1 gap-1.5', stacked ? 'flex-col' : 'items-center')}>
      <PersonInfo name={name} phone={phone} compact={compact} />
      <SlotActions name={name} onSwap={() => setEditing(true)} onRemove={remove} />
    </div>
  )
}

// Empty-slot equivalent: a button that reveals a restyled <select> of
// eligible, not-already-taken employees in place.
function EmptySlotPicker({
  compact,
  eligible,
  takenIds,
  shiftCounts,
  duty,
  buttonLabel,
  filled,
  onPick,
}: {
  compact: boolean
  eligible: Employee[]
  takenIds: Set<string>
  shiftCounts: Record<string, ShiftCountInfo>
  duty: Duty
  buttonLabel: string
  filled?: boolean
  onPick: (employeeId: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const otherRole = useOtherRole(duty)

  if (editing) {
    return (
      <select
        autoFocus
        className={pickerSelectClass}
        style={pickerSelectStyle}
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
          .filter((e) => !takenIds.has(e.id) || !!otherRole(e.id))
          .map((e) => (
            <option key={e.id} value={e.id}>
              {pickerLabel(nameWithStar(e.full_name, shiftCounts, e.id, duty), otherRole(e.id))}
            </option>
          ))}
      </select>
    )
  }

  return (
    <button
      type="button"
      onClick={() => setEditing(true)}
      className={cn('w-fit rounded-xl px-3 font-semibold', compact ? 'h-8 text-xs' : 'h-9 text-sm', filled ? '' : 'text-white')}
      style={filled ? { background: C.subtleBg, color: C.textMuted } : { background: C.primary }}
    >
      {buttonLabel}
    </button>
  )
}

// One row of a split bartender pair -- opening side next to closing side,
// either occupied (editable) or still open (pickable). Mirrors the real
// page's PartialDutyCellPair, including the pairedWith exclusion so a split
// person can be picked straight back into their own missing side, or swap
// directly into the other side's slot, in one action.
function SplitPairRow({
  openingPerson,
  closingPerson,
  openingShift,
  closingShift,
  openingLabel,
  closingLabel,
  employeeNames,
  shiftCounts,
  employeePhones,
  duty,
  eligible,
  takenIds,
  compact,
  onSwapSingle,
  onAssignSingle,
  onUnify,
  onRemove,
  confirmRemove,
}: {
  openingPerson?: DutyPerson
  closingPerson?: DutyPerson
  openingShift: Shift
  closingShift: Shift
  openingLabel: string
  closingLabel: string
  employeeNames: Record<string, string>
  shiftCounts: Record<string, ShiftCountInfo>
  employeePhones: Record<string, string>
  duty: Duty
  eligible: Employee[]
  takenIds: Set<string>
  compact: boolean
  onSwapSingle?: (oldAssignmentId: string, newEmployeeId: string, shiftId: string) => void
  onAssignSingle?: (employeeId: string, shiftId: string) => void
  onUnify?: (employeeId: string, shiftId: string) => void
  onRemove: (assignmentIds: string[]) => void
  confirmRemove: (employeeId: string) => Promise<boolean>
}) {
  function cell(person: DutyPerson | undefined, shift: Shift, otherShift: Shift, sideLabel: string, pairedWith?: DutyPerson) {
    const cellTakenIds = pairedWith ? new Set(takenIds) : takenIds
    if (pairedWith) cellTakenIds.delete(pairedWith.employee_id)

    return (
      <div className="flex flex-col gap-1 rounded-xl border border-dashed px-2.5 py-2" style={{ borderColor: C.border }}>
        <span className="text-[10px] font-semibold" style={{ color: C.textMuted }}>
          {sideLabel}
        </span>
        {person ? (
          (() => {
            const occupiedId = (person.openingAssignmentId ?? person.closingAssignmentId)!
            return (
              <EditableDutyName
                name={nameWithStar(employeeNames[person.employee_id] ?? '—', shiftCounts, person.employee_id, duty)}
                phone={employeePhones[person.employee_id]}
                compact={compact}
                eligible={eligible}
                takenIds={cellTakenIds}
                shiftCounts={shiftCounts}
                duty={duty}
                currentEmployeeId={person.employee_id}
                onSwap={(newId) => onSwapSingle?.(occupiedId, newId, shift.id)}
                onRemove={() => onRemove([occupiedId])}
                onUnify={() => onUnify?.(person.employee_id, otherShift.id)}
                confirmRemove={() => confirmRemove(person.employee_id)}
                stacked
              />
            )
          })()
        ) : (
          <EmptySlotPicker
            compact={compact}
            eligible={eligible}
            takenIds={cellTakenIds}
            shiftCounts={shiftCounts}
            duty={duty}
            buttonLabel="שבץ אותי"
            onPick={(id) => onAssignSingle?.(id, shift.id)}
          />
        )}
      </div>
    )
  }

  return (
    <div className="grid grid-cols-2 gap-2">
      {cell(openingPerson, openingShift, closingShift, openingLabel, closingPerson)}
      {cell(closingPerson, closingShift, openingShift, closingLabel, openingPerson)}
    </div>
  )
}

function BarManagerBody({
  employeeId,
  employeeNames,
  shiftCounts,
  shiftManagers,
  myEmployeeId,
  viewerCanManage,
  canPickAnyone,
  disabled,
  dateLabel,
  confirmAssign,
  onSet,
  compact,
}: {
  employeeId: string | null
  employeeNames: Record<string, string>
  shiftCounts: Record<string, ShiftCountInfo>
  shiftManagers: Employee[]
  myEmployeeId: string | null
  viewerCanManage: boolean
  canPickAnyone: boolean
  disabled: boolean
  dateLabel: string
  confirmAssign: (details: ConfirmAssignState) => Promise<boolean>
  onSet: (employeeId: string | null) => void
  compact: boolean
}) {
  const [editing, setEditing] = useState(false)
  const iAmEligible = !!myEmployeeId && shiftManagers.some((e) => e.id === myEmployeeId)
  const otherRoleBM = useOtherRole('bar_manager')
  const name = employeeId ? nameWithStar(employeeNames[employeeId] ?? '—', shiftCounts, employeeId, 'bar_manager') : null
  const textSize = compact ? 'text-sm' : 'text-base'

  // Bartenders never touch this row -- read only.
  if (!viewerCanManage) {
    return (
      <p className={textSize} style={{ color: employeeId ? C.text : C.textMuted }}>
        {employeeId ? name : disabled ? 'מבוטל' : 'עדיין לא שובץ'}
      </p>
    )
  }

  // Shift manager: self-assign only, no editing once set.
  if (!canPickAnyone) {
    if (employeeId && employeeId === myEmployeeId) {
      // Their own evening: they can take themselves off it (asks first).
      return (
        <div className="flex min-w-0 items-center gap-1.5">
          <PersonInfo name={name!} phone={undefined} compact={compact} />
          <button
            type="button"
            aria-label={`הסרת ${name} מהמשמרת`}
            title="הסרה מהמשמרת"
            onClick={async () => {
              const ok = await confirmAssign({
                title: 'איזה באסה! לא מסתדר?',
                action: 'remove',
                dateLabel,
                hoursLabel: AREA_SUPERVISOR_HOURS,
                role: 'bar_manager',
              })
              if (ok) onSet(null)
            }}
            className="flex size-9 shrink-0 items-center justify-center rounded-full"
            style={{ background: C.errorBg, color: C.error }}
          >
            <Minus className="size-5" strokeWidth={3} />
          </button>
        </div>
      )
    }
    if (employeeId) return <p className={cn('font-medium', textSize)} style={{ color: C.text }}>{name}</p>
    if (disabled) return <p className={textSize} style={{ color: C.textMuted }}>מבוטל</p>
    return (
      <AssociateMeButton
        compact={compact}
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
      />
    )
  }

  // Administrator: full picker.
  if (!employeeId && disabled) return <p className={textSize} style={{ color: C.textMuted }}>מבוטל</p>

  if (editing) {
    return (
      <select
        autoFocus
        className={pickerSelectClass}
        style={pickerSelectStyle}
        defaultValue=""
        onBlur={() => setEditing(false)}
        onChange={(e) => {
          const v = e.target.value
          setEditing(false)
          if (v === '__remove__') onSet(null)
          else if (v) onSet(v)
        }}
      >
        <option value="">{employeeId ? 'החלפה ב…' : 'בחר/י מרשימה'}</option>
        {shiftManagers
          .filter((e) => e.id !== employeeId)
          .map((e) => (
            <option key={e.id} value={e.id}>
              {pickerLabel(nameWithStar(e.full_name, shiftCounts, e.id, 'bar_manager'), otherRoleBM(e.id))}
            </option>
          ))}
      </select>
    )
  }

  if (employeeId) {
    return (
      <div className="flex min-w-0 items-center gap-1.5">
        <PersonInfo name={name!} phone={undefined} compact={compact} />
        <SlotActions
          name={name!}
          onSwap={() => setEditing(true)}
          onRemove={async () => {
            const ok = await confirmAssign({
              title: `להסיר את ${employeeNames[employeeId] ?? ''} מהמשמרת?`,
              action: 'remove',
              removeOther: true,
              dateLabel,
              hoursLabel: AREA_SUPERVISOR_HOURS,
              role: 'bar_manager',
            })
            if (ok) onSet(null)
          }}
        />
      </div>
    )
  }

  return (
    <div className="flex items-center gap-2">
      <AssociateMeButton compact={compact} disabled={!iAmEligible} onClick={() => myEmployeeId && onSet(myEmployeeId)} />
      <button
        type="button"
        onClick={() => setEditing(true)}
        className="text-xs font-semibold underline-offset-2 hover:underline"
        style={{ color: C.textMuted }}
      >
        בחר/י מרשימה
      </button>
    </div>
  )
}

function AreaSupervisorBody({
  employeeId,
  phone,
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
  compact,
  readOnly = false,
}: {
  employeeId: string | null
  phone: string | undefined
  eligible: Employee[]
  employeeNames: Record<string, string>
  shiftCounts: Record<string, ShiftCountInfo>
  myEmployeeId: string | null
  viewerCanManage: boolean
  canSelfRemove: boolean
  disabled: boolean
  dateLabel: string
  confirmAssign: (details: ConfirmAssignState) => Promise<boolean>
  showInfo: (details: InfoDialogState) => Promise<void>
  onSet: (employeeId: string | null) => void
  compact: boolean
  // Names only, no sign-up or remove -- the wizard shows every duty but
  // only lets the viewer act on the one they picked.
  readOnly?: boolean
}) {
  const [editing, setEditing] = useState(false)
  const iAmEligible = !!myEmployeeId && eligible.some((e) => e.id === myEmployeeId)
  const otherRoleAS = useOtherRole('area_supervisor')
  const isMine = !!employeeId && employeeId === myEmployeeId && !readOnly
  const name = employeeId ? nameWithStar(employeeNames[employeeId] ?? '—', shiftCounts, employeeId, 'area_supervisor') : null
  const textSize = compact ? 'text-sm' : 'text-base'

  const assignSelf = async () => {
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
  }

  if (viewerCanManage) {
    if (!employeeId && disabled) return <p className={textSize} style={{ color: C.textMuted }}>מבוטל</p>

    if (editing) {
      return (
        <select
          autoFocus
          className={pickerSelectClass}
          style={pickerSelectStyle}
          defaultValue=""
          onBlur={() => setEditing(false)}
          onChange={(e) => {
            const v = e.target.value
            setEditing(false)
            if (v === '__remove__') onSet(null)
            else if (v) onSet(v)
          }}
        >
          <option value="">{employeeId ? 'החלפה ב…' : 'בחר/י מרשימה'}</option>
          {eligible
            .filter((e) => e.id !== employeeId)
            .map((e) => (
              <option key={e.id} value={e.id}>
                {pickerLabel(nameWithStar(e.full_name, shiftCounts, e.id, 'area_supervisor'), otherRoleAS(e.id))}
              </option>
            ))}
        </select>
      )
    }

    if (employeeId) {
      return (
        <div className="flex min-w-0 items-center gap-1.5">
          <PersonInfo name={name!} phone={phone} compact={compact} />
          <SlotActions
            name={name!}
            onSwap={() => setEditing(true)}
            onRemove={async () => {
              const ok = await confirmAssign({
                title: `להסיר את ${employeeNames[employeeId] ?? ''} מהמשמרת?`,
                action: 'remove',
                removeOther: true,
                dateLabel,
                hoursLabel: AREA_SUPERVISOR_HOURS,
                role: 'area_supervisor',
              })
              if (ok) onSet(null)
            }}
          />
        </div>
      )
    }

    return (
      <div className="flex items-center gap-2">
        <AssociateMeButton compact={compact} disabled={!iAmEligible} onClick={assignSelf} />
        <button
          type="button"
          onClick={() => setEditing(true)}
          className="text-xs font-semibold underline-offset-2 hover:underline"
          style={{ color: C.textMuted }}
        >
          בחר/י מרשימה
        </button>
      </div>
    )
  }

  // Self-service.
  return (
    <>
      {employeeId && !isMine && (
        <div>
          <p className={cn('truncate font-medium', textSize)} style={{ color: C.text }}>
            {name}
          </p>
          <PhoneLine phone={phone} compact={compact} />
        </div>
      )}
      {isMine && (
        <MineRow
          name={name!}
          phone={phone}
          compact={compact}
          onCancel={async () => {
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
        />
      )}
      {!employeeId && disabled && <p className={textSize} style={{ color: C.textMuted }}>מבוטל</p>}
      {!employeeId && !disabled && readOnly && (
        <p className={textSize} style={{ color: C.textMuted }}>
          עדיין לא שובץ
        </p>
      )}
      {!employeeId && !disabled && !readOnly && <AssociateMeButton compact={compact} disabled={!iAmEligible} onClick={assignSelf} />}
    </>
  )
}

function DutyListBody({
  role,
  max,
  openingShift,
  closingShift,
  openingAssignments,
  closingAssignments,
  eligible,
  employeeNames,
  shiftCounts,
  employeePhones,
  myEmployeeId,
  viewerCanManage,
  canSelfRemove,
  takenIds,
  dateLabel,
  hoursLabel,
  compact,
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
  splitOpeningFrom,
  readOnly = false,
}: {
  role: Duty
  max: number
  openingShift?: Shift
  closingShift?: Shift
  openingAssignments: ShiftAssignment[]
  closingAssignments: ShiftAssignment[]
  eligible: Employee[]
  employeeNames: Record<string, string>
  shiftCounts: Record<string, ShiftCountInfo>
  employeePhones: Record<string, string>
  myEmployeeId: string | null
  viewerCanManage: boolean
  canSelfRemove: boolean
  takenIds: Set<string>
  dateLabel: string
  hoursLabel: string
  compact: boolean
  confirmAssign: (details: ConfirmAssignState) => Promise<boolean>
  showInfo: (details: InfoDialogState) => Promise<void>
  onAssign: (employeeId: string) => void
  onRemove: (assignmentIds: string[]) => void
  onSwap: (oldAssignmentIds: string[], newEmployeeId: string) => void
  allowSplit?: boolean
  onSplit?: (closingAssignmentId: string) => void
  onSwapSingle?: (oldAssignmentId: string, newEmployeeId: string, shiftId: string) => void
  onUnify?: (employeeId: string, shiftId: string) => void
  onAssignSingle?: (employeeId: string, shiftId: string) => void
  // Start of the opening half when the duty starts later than the
  // opening shift (area managers: 19:45, not 19:30).
  splitOpeningFrom?: string
  // Names only, no sign-up or remove -- see AreaSupervisorBody.
  readOnly?: boolean
}) {
  const people = mergeDutyPeople(openingAssignments, closingAssignments)
  const iAmEligible = !!myEmployeeId && eligible.some((e) => e.id === myEmployeeId)
  const anyShiftId = openingShift?.id ?? closingShift?.id

  const confirmRemove = (employeeId: string) =>
    confirmAssign({
      title: `להסיר את ${employeeNames[employeeId] ?? ''} מהמשמרת?`,
      action: 'remove',
      removeOther: true,
      dateLabel,
      hoursLabel,
      role,
    })

  async function associateMe() {
    if (!myEmployeeId) return
    const ok = await confirmAssign({ title: 'איזה כיף!', action: 'assign', dateLabel, hoursLabel, role })
    if (!ok) return
    onAssign(myEmployeeId)
  }

  if (viewerCanManage) {
    const bothShiftsActive = !!openingShift && !!closingShift
    const fullyPaired = bothShiftsActive ? people.filter((p) => p.openingAssignmentId && p.closingAssignmentId) : people
    const openingOnly = bothShiftsActive ? people.filter((p) => p.openingAssignmentId && !p.closingAssignmentId) : []
    const closingOnly = bothShiftsActive ? people.filter((p) => !p.openingAssignmentId && p.closingAssignmentId) : []

    return (
      <div className="flex flex-col gap-2">
        {fullyPaired.map((person) => (
          <div key={person.employee_id} className="flex items-start justify-between gap-2">
            <EditableDutyName
              name={nameWithStar(employeeNames[person.employee_id] ?? '—', shiftCounts, person.employee_id, role)}
              phone={employeePhones[person.employee_id]}
              compact={compact}
              eligible={eligible}
              takenIds={takenIds}
              shiftCounts={shiftCounts}
              duty={role}
              currentEmployeeId={person.employee_id}
              onSwap={(newId) => onSwap(person.assignmentIds, newId)}
              onRemove={() => onRemove(person.assignmentIds)}
              confirmRemove={() => confirmRemove(person.employee_id)}
            />
            {allowSplit && bothShiftsActive && (
              <button
                type="button"
                onClick={() => onSplit?.(person.closingAssignmentId!)}
                className={cn('shrink-0 rounded-xl px-3 font-semibold', compact ? 'h-8 text-xs' : 'h-9 text-sm')}
                style={{ background: C.subtleBg, color: C.textMuted }}
              >
                פיצול
              </button>
            )}
          </div>
        ))}

        {(openingOnly.length > 0 || closingOnly.length > 0) &&
          Array.from({ length: Math.max(openingOnly.length, closingOnly.length) }, (_, i) => i).map((i) => (
            <SplitPairRow
              key={i}
              openingPerson={openingOnly[i]}
              closingPerson={closingOnly[i]}
              openingShift={openingShift!}
              closingShift={closingShift!}
              openingLabel={`פתיחה ${splitOpeningFrom ?? formatTime(openingShift!.start_time)}–${formatTime(openingShift!.end_time)}`}
              closingLabel={`סגירה ${formatTime(closingShift!.start_time)}–${formatTime(closingShift!.end_time)}`}
              employeeNames={employeeNames}
              shiftCounts={shiftCounts}
              employeePhones={employeePhones}
              duty={role}
              eligible={eligible}
              takenIds={takenIds}
              compact={compact}
              onSwapSingle={onSwapSingle}
              onAssignSingle={onAssignSingle}
              onUnify={onUnify}
              onRemove={onRemove}
              confirmRemove={confirmRemove}
            />
          ))}

        {people.length === 0 && (
          <p className={cn(compact ? 'text-sm' : 'text-base')} style={{ color: C.textMuted }}>
            עדיין לא שובץ
          </p>
        )}

        {people.length < max && anyShiftId && (
          <EmptySlotPicker
            compact={compact}
            eligible={eligible}
            takenIds={takenIds}
            shiftCounts={shiftCounts}
            duty={role}
            buttonLabel={people.length > 0 ? 'הוספת שיבוץ נוסף' : 'שבץ אותי'}
            filled={people.length > 0}
            onPick={onAssign}
          />
        )}
      </div>
    )
  }

  // Self-service.
  const mine = readOnly ? undefined : people.find((p) => p.employee_id === myEmployeeId)
  const others = mine ? people.filter((p) => p.employee_id !== myEmployeeId) : people

  return (
    <div className="flex flex-col gap-2">
      {others.map((p) => (
        <div key={p.employee_id}>
          <p className={cn('truncate font-medium', compact ? 'text-sm' : 'text-base')} style={{ color: C.text }}>
            {nameWithStar(employeeNames[p.employee_id] ?? '—', shiftCounts, p.employee_id, role)}
          </p>
          <PhoneLine phone={employeePhones[p.employee_id]} compact={compact} />
        </div>
      ))}
      {others.length === 0 && !mine && (
        <p className={cn(compact ? 'text-sm' : 'text-base')} style={{ color: C.textMuted }}>
          עדיין לא שובץ
        </p>
      )}
      {mine && (
        <MineRow
          name={nameWithStar(employeeNames[mine.employee_id] ?? '—', shiftCounts, mine.employee_id, role)}
          phone={employeePhones[mine.employee_id]}
          compact={compact}
          onCancel={async () => {
            if (canSelfRemove) {
              const ok = await confirmAssign({ title: 'איזה באסה! לא מסתדר?', action: 'remove', dateLabel, hoursLabel, role })
              if (!ok) return
              onRemove(mine.assignmentIds)
            } else {
              showInfo({
                title: 'איזה באסה! לא מסתדר?',
                body: 'לא ניתן לבטל משמרת בסמיכות למועד המשמרת. אנא צור/י קשר עם מנהל הבר של המשמרת.',
              })
            }
          }}
        />
      )}
      {!mine && !readOnly && (
        <AssociateMeButton compact={compact} disabled={!iAmEligible || people.length >= max || !anyShiftId} onClick={associateMe} />
      )}
    </div>
  )
}

function DutyCard({
  label,
  icon: Icon,
  iconBg,
  hoursLabel,
  isGap,
  status,
  compact,
  children,
}: {
  label: string
  icon: LucideIcon
  iconBg: string
  hoursLabel: string
  isGap: boolean
  status: EffectiveShiftStatus
  compact: boolean
  children: ReactNode
}) {
  const tone = isGap ? { bg: C.warningBg, fg: C.warning } : statusTone(status)
  const iconSize = compact ? 'size-11' : 'size-14'

  return (
    <div
      className="relative rounded-2xl border"
      style={{
        background: C.card,
        borderColor: C.border,
        paddingTop: compact ? 12 : 16,
        paddingBottom: compact ? 10 : 14,
        // Explicit physical sides via inline style, not Tailwind's pr-*/pl-*
        // utilities -- those (and left-*/right-*) resolve as RTL-logical in
        // this setup, which silently swaps sides under dir="rtl".
        paddingRight: compact ? 10 : 14,
        paddingLeft: compact ? 20 : 24,
      }}
    >
      <span
        className="absolute rounded-full px-2.5 py-1 text-xs font-semibold"
        style={{ background: tone.bg, color: tone.fg, top: 10, left: 12 }}
      >
        {isGap ? 'חסר שיבוץ' : effectiveStatusLabels[status]}
      </span>

      <div
        className={cn('absolute flex items-center justify-center rounded-full ring-4', iconSize)}
        style={{ background: iconBg, ['--tw-ring-color' as string]: C.subtleBg, top: -16, right: 12 }}
      >
        <Icon className={cn('text-white', compact ? 'size-5' : 'size-6')} />
      </div>

      <div className={cn('flex flex-col gap-2 pr-1', compact ? 'pt-9' : 'pt-10')}>
        <div>
          <p className={cn('font-semibold', compact ? 'text-base' : 'text-lg')} style={{ color: C.text }}>
            {label}
          </p>
          <div className="mt-0.5 flex items-center gap-1" style={{ color: C.textSecondary }}>
            <Clock className="size-4 shrink-0" />
            <span className={compact ? 'text-xs' : 'text-sm'}>{hoursLabel}</span>
          </div>
        </div>
        {children}
      </div>
    </div>
  )
}

// Also rendered by the onboarding wizard's shift list, so the wizard shows
// each evening exactly as this page does.
const reminderSentFormatter = new Intl.DateTimeFormat('he-IL', {
  timeZone: 'Asia/Jerusalem',
  day: 'numeric',
  month: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

export function WeekSection({
  week,
  shifts,
  assignmentsByShift,
  teamByWeek,
  shiftManagers,
  dutyEligible,
  areaSupervisorEligible,
  employeeNames,
  shiftCounts,
  employeePhones,
  myEmployeeId,
  compact,
  canManage: canManageProp,
  supervisesArea,
  isAdmin,
  onSaved,
  selfServiceDuty,
  closingProgress,
  archived,
}: {
  week: string
  shifts: WeekShifts
  assignmentsByShift: Map<string, ShiftAssignment[]>
  teamByWeek: Map<string, string>
  shiftManagers: Employee[]
  dutyEligible: Employee[]
  areaSupervisorEligible: Employee[]
  employeeNames: Record<string, string>
  shiftCounts: Record<string, ShiftCountInfo>
  employeePhones: Record<string, string>
  myEmployeeId: string | null
  compact: boolean
  canManage: boolean
  // Area supervisors manage area managers (only) on upcoming evenings --
  // mirrors shift_assignments_*_area_managers_by_supervisor's RLS.
  supervisesArea: boolean
  isAdmin: boolean
  onSaved: () => void
  // Set by the onboarding wizard: no manager controls (status, close or
  // cancel the shift, assigning others) for anyone, and the viewer can
  // only sign themselves up for (or off) this one duty -- every other
  // card is read-only.
  selfServiceDuty?: Duty
  // Archive only: how far an unfinished closing got, for "המשך סגירה".
  closingProgress?: { counted: number; total: number }
  // Archive: a past evening, read-only for anyone who can't manage shifts.
  archived?: boolean
}) {
  const canManage = canManageProp && !selfServiceDuty
  const [error, setError] = useState<string | null>(null)
  const [showCancelForm, setShowCancelForm] = useState(false)
  const [showReminder, setShowReminder] = useState(false)
  const [cancelReason, setCancelReason] = useState('')
  const [cancelling, setCancelling] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const { confirmAssign, dialogState, handleApprove, handleDecline } = useConfirmAssign()
  const { showInfo, infoState, handleClose } = useInfoDialog()

  const activeOpening = shifts.opening && shifts.opening.status !== 'cancelled' ? shifts.opening : undefined
  const activeClosing = shifts.closing && shifts.closing.status !== 'cancelled' ? shifts.closing : undefined
  const weekFullyCancelled = !activeOpening && !activeClosing && !!(shifts.opening || shifts.closing)

  const openingId = shifts.opening?.id
  const closingId = shifts.closing?.id
  const openingAll = openingId ? (assignmentsByShift.get(openingId) ?? []) : []
  const closingAll = closingId ? (assignmentsByShift.get(closingId) ?? []) : []
  const byRole = (role: string) => ({
    opening: openingAll.filter((a) => a.assignment_role === role),
    closing: closingAll.filter((a) => a.assignment_role === role),
  })
  const bartenders = byRole('bartender')
  const areaManagers = byRole('area_manager')
  const areaSupervisors = byRole('area_supervisor')

  // Anyone already holding any duty on either of this week's shifts -- a
  // manager's picker excludes these from "add new" regardless of which
  // duty they're currently in.
  const weekTakenIds = new Set([...openingAll, ...closingAll].map((a) => a.employee_id))
  const { appUser: viewer } = useAppUserContext()
  const canCancelShifts = canManage && !!viewer.can_cancel_shifts
  const eveningRoles = new Map([...openingAll, ...closingAll].map((a) => [a.employee_id, a.assignment_role] as const))

  // One duty per person per evening (the database enforces it). Picking
  // someone who already holds another duty asks to move them, then frees
  // that duty first. Returns false when the move was declined or failed.
  async function moveFromOtherRole(employeeId: string, role: ShiftAssignmentRole) {
    const current = eveningRoles.get(employeeId)
    if (!current || current === role) return true
    const name = employeeNames[employeeId] ?? 'העובד/ת'
    const ok = window.confirm(
      `${name} כבר משובץ/ת בערב הזה כ${shiftAssignmentRoleLabels[current]}.\nלהעביר לתפקיד ${shiftAssignmentRoleLabels[role]}?`,
    )
    if (!ok) return false
    const { error: freeError } =
      current === 'bar_manager'
        ? await supabase.rpc('set_weekly_shift_manager', { p_week_start: week, p_employee_id: null })
        : await supabase
            .from('shift_assignments')
            .delete()
            .eq('employee_id', employeeId)
            .eq('assignment_role', current)
            .in('shift_id', [openingId, closingId].filter((id): id is string => !!id))
    if (freeError) {
      setError(friendlyAssignmentError(freeError))
      return false
    }
    return true
  }

  // Matches shift_assignments_delete_self_future_week's RLS: a bartender
  // can only remove their own assignment for a strictly-future week.
  const canSelfRemove = week > toDateStr(activeWeekStart())
  const canManageAreaManagers = canManage || (!selfServiceDuty && supervisesArea && week >= toDateStr(activeWeekStart()))
  const readOnlyFor = (duty: Duty) => (!!selfServiceDuty && selfServiceDuty !== duty) || (!!archived && !canManage)

  const bartenderMax = activeOpening?.required_staff_count ?? activeClosing?.required_staff_count ?? 3
  // The bar manager can shrink (or restore) the bartender places for one
  // evening, e.g. when 2 are enough; self sign-up on /shifts and in the
  // wizard then stops at the new number (the database enforces it too).
  const MAX_BARTENDER_PLACES = 3
  // Never fewer than 2 bartender places, nor fewer than those already signed up.
  const MIN_BARTENDER_PLACES = 2
  const minBartenderPlaces = Math.max(MIN_BARTENDER_PLACES, bartenders.opening.length, bartenders.closing.length)
  const canChangePlaces =
    canManage && !weekFullyCancelled && week >= toDateStr(activeWeekStart()) && !!(activeOpening || activeClosing)
  const [savingPlaces, setSavingPlaces] = useState(false)

  async function changeBartenderPlaces(next: number) {
    const ids = [activeOpening?.id, activeClosing?.id].filter((v): v is string => !!v)
    if (ids.length === 0) return
    setSavingPlaces(true)
    setError(null)
    const { error: updateError } = await supabase.from('shifts').update({ required_staff_count: next }).in('id', ids)
    setSavingPlaces(false)
    if (updateError) {
      setError(updateError.message)
      return
    }
    onSaved()
  }
  const eveningHours =
    activeOpening && activeClosing
      ? `${formatTime(activeOpening.start_time)}–${formatTime(activeClosing.end_time)}`
      : activeOpening
        ? `${formatTime(activeOpening.start_time)}–${formatTime(activeOpening.end_time)}`
        : activeClosing
          ? `${formatTime(activeClosing.start_time)}–${formatTime(activeClosing.end_time)}`
          : ''

  const barManagerId = teamByWeek.get(week) ?? null
  const bartenderPeople = mergeDutyPeople(bartenders.opening, bartenders.closing)
  const areaManagerPeople = mergeDutyPeople(areaManagers.opening, areaManagers.closing)
  const areaSupervisorId = areaSupervisors.opening[0]?.employee_id ?? areaSupervisors.closing[0]?.employee_id ?? null

  // Same evening-wide gap checks as the real page's CombinedStatus -- a
  // manager-only informational summary line, not shown to anyone else.
  const primaryShift = shifts.closing ?? shifts.opening
  const openForStaffing =
    !!primaryShift &&
    primaryShift.status !== 'cancelled' &&
    (primaryShift.effective_status === 'published' || primaryShift.effective_status === 'active')
  const gaps: string[] = []
  if (primaryShift && openForStaffing) {
    if (primaryShift.required_staff_count !== null && bartenderPeople.length < primaryShift.required_staff_count) {
      gaps.push('תת-איוש ברמנים/יות')
    }
    if (areaManagerPeople.length === 0) {
      gaps.push('אין אחראי/ת מתחם')
    }
    if (bartenderPeople.length > 0 && !hasSenior(bartenderPeople, shiftCounts, 'bartender')) {
      gaps.push('אין ברמן/ית בכיר/ה')
    }
    if (areaManagerPeople.length > 0 && !hasSenior(areaManagerPeople, shiftCounts, 'area_manager')) {
      gaps.push('אין אחראי/ת מתחם בכיר/ה')
    }
  }

  const cancellableShiftIds = [
    shifts.opening && shifts.opening.status !== 'cancelled' ? shifts.opening.id : null,
    shifts.closing && shifts.closing.status !== 'cancelled' ? shifts.closing.id : null,
  ].filter((v): v is string => !!v)
  const cancelledShiftIds = [
    shifts.opening?.status === 'cancelled' ? shifts.opening.id : null,
    shifts.closing?.status === 'cancelled' ? shifts.closing.id : null,
  ].filter((v): v is string => !!v)

  // A manager just assigned someone else: if notifications are on but that
  // person hasn't chosen how to get them, say so -- no message will reach them.
  async function warnIfNotNotified(employeeId: string | null) {
    if (!employeeId || employeeId === myEmployeeId) return
    const [{ data: channels }, { data: person }] = await Promise.all([
      supabase.rpc('notification_channels'),
      supabase.from('employees').select('notify_email, notify_whatsapp').eq('id', employeeId).single(),
    ])
    const on = (channels as { email: boolean; whatsapp: boolean }[] | null)?.[0]
    if (!on || !(on.email || on.whatsapp) || !person) return
    if ((on.email && person.notify_email) || (on.whatsapp && person.notify_whatsapp)) return
    showInfo({
      title: 'השיבוץ נשמר',
      body: `${employeeNames[employeeId] ?? 'העובד/ת'} עוד לא בחר/ה איך לקבל עדכונים, ולכן לא תישלח אליו/ה הודעה על השיבוץ.`,
    })
  }

  async function handleSetShiftManager(employeeId: string | null) {
    setError(null)
    if (employeeId && !(await moveFromOtherRole(employeeId, 'bar_manager'))) return
    const { error: rpcError } = await supabase.rpc('set_weekly_shift_manager', { p_week_start: week, p_employee_id: employeeId })
    if (rpcError) {
      setError(rpcError.message)
      return
    }
    onSaved()
    warnIfNotNotified(employeeId)
  }

  async function handleAssignDuty(employeeId: string, role: ShiftAssignmentRole) {
    setError(null)
    if (!(await moveFromOtherRole(employeeId, role))) return
    const shiftIds =
      role === 'bartender'
        ? [
            activeOpening && bartenders.opening.length < bartenderMax ? activeOpening.id : null,
            activeClosing && bartenders.closing.length < bartenderMax ? activeClosing.id : null,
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
    warnIfNotNotified(employeeId)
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
    if (!(await moveFromOtherRole(newEmployeeId, role))) return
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
    warnIfNotNotified(newEmployeeId)
  }

  async function handleUnifyDuty(employeeId: string, role: ShiftAssignmentRole, shiftId: string) {
    setError(null)
    if (!(await moveFromOtherRole(employeeId, role))) return
    const { error: insertError } = await supabase
      .from('shift_assignments')
      .insert({ shift_id: shiftId, employee_id: employeeId, assignment_role: role })
    if (insertError) {
      setError(friendlyAssignmentError(insertError))
      return
    }
    onSaved()
  }

  async function handleSwapSingleDuty(oldAssignmentId: string, newEmployeeId: string, role: ShiftAssignmentRole, shiftId: string) {
    setError(null)
    if (!(await moveFromOtherRole(newEmployeeId, role))) return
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
    warnIfNotNotified(newEmployeeId)
  }

  async function handleSetAreaSupervisor(employeeId: string | null) {
    setError(null)
    if (employeeId && !(await moveFromOtherRole(employeeId, 'area_supervisor'))) return
    const existingIds = [areaSupervisors.opening[0]?.id, areaSupervisors.closing[0]?.id].filter((id): id is string => !!id)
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
    warnIfNotNotified(employeeId)
  }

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

  async function handleRestoreWeek() {
    if (!confirm('לשחזר את המשמרת?')) return
    setRestoring(true)
    setError(null)
    const { error: restoreError } = await supabase.rpc('restore_cancelled_shifts', { p_shift_ids: cancelledShiftIds })
    setRestoring(false)
    if (restoreError) {
      setError(restoreError.message)
      return
    }
    onSaved()
  }

  const dateLabel = shifts.opening?.start_time
    ? weekLabelFormatter.format(new Date(shifts.opening.start_time))
    : shifts.closing?.start_time
      ? weekLabelFormatter.format(new Date(shifts.closing.start_time))
      : weekLabelFormatter.format(shiftDateOfWeek(week))
  const weekdayLabel = new Intl.DateTimeFormat('he-IL', { weekday: 'long' }).format(shiftDateOfWeek(week))
  const cardStatus = activeOpening?.effective_status ?? activeClosing?.effective_status ?? 'published'

  // Same conditions as always (the closing page itself only opens for these
  // statuses); the button just sits at the top of the card now. Orange once
  // the evening is over and still waiting to be closed.
  const closingStatus = shifts.closing?.effective_status
  const closeHref =
    canManage &&
    shifts.closing &&
    (closingStatus === 'active' || closingStatus === 'waiting_for_closure' || closingStatus === 'reopened')
      ? `/shifts/${shifts.closing.id}/close`
      : null
  const closeIsLate = closingStatus === 'waiting_for_closure' || closingStatus === 'reopened'
  const closeInProgress = !!closingProgress && closingProgress.counted > 0
  const closeNote = closeInProgress
    ? `ספירת מלאי: ${closingProgress!.counted} מתוך ${closingProgress!.total} נספרו`
    : null

  return (
    <EveningRolesContext.Provider value={eveningRoles}>
    <div
      className={cn('flex flex-col rounded-3xl border', compact ? 'gap-5 p-3 pt-4' : 'gap-6 p-4 pt-5')}
      style={{ background: C.subtleBg, borderColor: C.border }}
    >
      <ConfirmAssignDialog state={dialogState} onApprove={handleApprove} onDecline={handleDecline} />
      <InfoDialog state={infoState} onClose={handleClose} />

      <div className="px-1">
        <h2 className={cn('font-bold', compact ? 'text-lg' : 'text-xl')} style={{ color: C.text }}>
          {dateLabel}
        </h2>
        <p className="text-sm" style={{ color: C.textMuted }}>
          {weekdayLabel}
        </p>
      </div>

      {canManage && (
        <div className="flex flex-wrap items-center gap-2 px-1 text-xs">
          <span style={{ color: C.textMuted }}>סטטוס</span>
          {primaryShift ? (
            <Link
              to={`/shifts/${primaryShift.id}`}
              className="rounded-full px-2 py-0.5 font-semibold hover:underline"
              style={{
                background: statusTone(primaryShift.effective_status).bg,
                color: statusTone(primaryShift.effective_status).fg,
              }}
            >
              {effectiveStatusLabels[primaryShift.effective_status]}
            </Link>
          ) : (
            <span style={{ color: C.textMuted }}>—</span>
          )}
          {gaps.map((g) => (
            <span key={g} className="font-medium" style={{ color: C.warning }}>
              {g}
            </span>
          ))}
        </div>
      )}

      {closeHref && (
        <Link
          to={closeHref}
          className="flex min-h-12 items-center justify-center gap-2 rounded-xl text-base font-bold"
          style={closeIsLate ? { background: C.accent, color: '#2B1A02' } : { background: C.primary, color: '#fff' }}
        >
          {closeInProgress ? <RotateCcw className="size-5" /> : <Lock className="size-5" />}
          {closeInProgress ? 'המשך סגירה' : 'סגירת משמרת'}
        </Link>
      )}
      {canManage && !weekFullyCancelled && week >= toDateStr(activeWeekStart()) && bartenderPeople.length > 0 && (
        <div className="flex flex-col gap-1">
          <button
            type="button"
            onClick={() => setShowReminder(true)}
            className="flex min-h-12 items-center justify-center gap-2 rounded-xl text-base font-extrabold"
            style={{ background: WHATSAPP_GREEN, color: WHATSAPP_TEXT }}
          >
            <WhatsAppIcon className="size-5" />
            שליחת תזכורת לצוות
          </button>
          <span className="px-1 text-xs" style={{ color: C.textSecondary }}>
            {primaryShift?.team_reminder_sent_at
              ? `תזכורת נשלחה ${reminderSentFormatter.format(new Date(primaryShift.team_reminder_sent_at))}${
                  primaryShift.team_reminder_sent_by_name ? ` ע״י ${primaryShift.team_reminder_sent_by_name}` : ''
                }`
              : 'תזכורת עוד לא נשלחה'}
          </span>
        </div>
      )}
      {showReminder && (
        <TeamReminderSheet
          shiftIds={[activeOpening?.id, activeClosing?.id].filter((v): v is string => !!v)}
          recipients={bartenderPeople.map((p) => ({
            employeeId: p.employee_id,
            name: employeeNames[p.employee_id] ?? '—',
            phone: employeePhones[p.employee_id],
          }))}
          dayLabel={`${weekdayLabel} ${dateLabel}`}
          hoursLabel={eveningHours}
          barManagerName={barManagerId ? (employeeNames[barManagerId] ?? null) : null}
          senderName={myEmployeeId ? (employeeNames[myEmployeeId] ?? null) : null}
          onClose={() => setShowReminder(false)}
          onSent={onSaved}
        />
      )}

      {closeHref && closeNote && (
        <p className="-mt-3 px-1 text-sm" style={{ color: C.textSecondary }}>
          {closeNote}
        </p>
      )}

      {weekFullyCancelled ? (
        <div className="rounded-2xl border p-3.5 text-center font-medium" style={{ background: C.errorBg, borderColor: C.border, color: C.error }}>
          השבוע הזה בוטל
        </div>
      ) : (
        <div className={cn('flex flex-col', compact ? 'gap-5' : 'gap-6')}>
          <DutyCard label="מנהל/ת בר" icon={Martini} iconBg={C.primary} hoursLabel={eveningHours} isGap={!barManagerId} status={cardStatus} compact={compact}>
            <BarManagerBody
              employeeId={barManagerId}
              employeeNames={employeeNames}
              shiftCounts={shiftCounts}
              shiftManagers={shiftManagers}
              myEmployeeId={myEmployeeId}
              // Wizard: the "self-assign only" shift-manager mode.
              viewerCanManage={canManage || selfServiceDuty === 'bar_manager'}
              canPickAnyone={isAdmin && !selfServiceDuty}
              disabled={weekFullyCancelled}
              dateLabel={dateLabel}
              confirmAssign={confirmAssign}
              onSet={handleSetShiftManager}
              compact={compact}
            />
          </DutyCard>

          <DutyCard
            label={`ברמנים/יות (עד ${bartenderMax})`}
            icon={Beer}
            iconBg={C.accent}
            hoursLabel={eveningHours}
            isGap={bartenderPeople.length === 0}
            status={cardStatus}
            compact={compact}
          >
            {canChangePlaces && (
              <div className="flex items-center justify-between gap-2 rounded-xl px-2.5 py-1.5" style={{ background: C.subtleBg }}>
                <span className="text-xs font-semibold" style={{ color: C.textSecondary }}>
                  מקומות לברמנים/יות בערב הזה
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label="פחות מקומות"
                    disabled={savingPlaces || bartenderMax <= MIN_BARTENDER_PLACES}
                    title={bartenderMax <= MIN_BARTENDER_PLACES ? 'מינימום 2 ברמנים/יות בערב' : undefined}
                    onClick={() => {
                      // Every place is taken: explain instead of silently refusing.
                      if (bartenderMax <= minBartenderPlaces) {
                        showInfo({
                          title: 'אי אפשר להוריד מקום',
                          body: `כבר משובצים ${minBartenderPlaces} ברמנים/יות לערב הזה. אי אפשר להגדיר מספר מקומות נמוך ממספר המשובצים. כדי להוריד מקום, קודם צריך להסיר ברמן/ית מהערב.`,
                        })
                        return
                      }
                      changeBartenderPlaces(bartenderMax - 1)
                    }}
                    className="flex size-8 items-center justify-center rounded-full border disabled:opacity-40"
                    style={{ borderColor: C.border, background: C.card }}
                  >
                    <Minus className="size-4" />
                  </button>
                  <span className="w-5 text-center text-base font-bold tabular-nums">{bartenderMax}</span>
                  <button
                    type="button"
                    aria-label="עוד מקום"
                    disabled={savingPlaces || bartenderMax >= MAX_BARTENDER_PLACES}
                    onClick={() => changeBartenderPlaces(bartenderMax + 1)}
                    className="flex size-8 items-center justify-center rounded-full border disabled:opacity-40"
                    style={{ borderColor: C.border, background: C.card }}
                  >
                    <Plus className="size-4" />
                  </button>
                </div>
              </div>
            )}
            <DutyListBody
              role="bartender"
              readOnly={readOnlyFor('bartender')}
              max={bartenderMax}
              openingShift={activeOpening}
              closingShift={activeClosing}
              openingAssignments={bartenders.opening}
              closingAssignments={bartenders.closing}
              eligible={dutyEligible}
              employeeNames={employeeNames}
              shiftCounts={shiftCounts}
              employeePhones={employeePhones}
              myEmployeeId={myEmployeeId}
              viewerCanManage={canManage}
              canSelfRemove={canSelfRemove}
              takenIds={weekTakenIds}
              dateLabel={dateLabel}
              hoursLabel={eveningHours}
              compact={compact}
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
          </DutyCard>

          <DutyCard
            label="מנהל/ת מתחם"
            icon={ShieldCheck}
            iconBg={C.info}
            hoursLabel={AREA_SUPERVISOR_HOURS}
            isGap={!areaSupervisorId}
            status={cardStatus}
            compact={compact}
          >
            <AreaSupervisorBody
              readOnly={readOnlyFor('area_supervisor')}
              employeeId={areaSupervisorId}
              phone={areaSupervisorId ? employeePhones[areaSupervisorId] : undefined}
              eligible={areaSupervisorEligible}
              employeeNames={employeeNames}
              shiftCounts={shiftCounts}
              myEmployeeId={myEmployeeId}
              viewerCanManage={canManage}
              canSelfRemove={canSelfRemove}
              disabled={weekFullyCancelled}
              dateLabel={dateLabel}
              confirmAssign={confirmAssign}
              showInfo={showInfo}
              onSet={handleSetAreaSupervisor}
              compact={compact}
            />
          </DutyCard>

          <DutyCard
            label="אחראי/ת מתחם (עד 2)"
            icon={Users}
            iconBg="#3F8F6B"
            hoursLabel={AREA_SUPERVISOR_HOURS}
            isGap={areaManagerPeople.length === 0}
            status={cardStatus}
            compact={compact}
          >
            <DutyListBody
              role="area_manager"
              readOnly={readOnlyFor('area_manager')}
              max={2}
              openingShift={activeOpening}
              closingShift={activeClosing}
              openingAssignments={areaManagers.opening}
              closingAssignments={areaManagers.closing}
              eligible={dutyEligible}
              employeeNames={employeeNames}
              shiftCounts={shiftCounts}
              employeePhones={employeePhones}
              myEmployeeId={myEmployeeId}
              viewerCanManage={canManageAreaManagers}
              canSelfRemove={canSelfRemove}
              takenIds={weekTakenIds}
              dateLabel={dateLabel}
              hoursLabel={AREA_SUPERVISOR_HOURS}
              compact={compact}
              confirmAssign={confirmAssign}
              showInfo={showInfo}
              onAssign={(employeeId) => handleAssignDuty(employeeId, 'area_manager')}
              onRemove={handleRemoveDuty}
              onSwap={(oldIds, newId) => handleSwapDuty(oldIds, newId, 'area_manager')}
              allowSplit
              splitOpeningFrom={AREA_SUPERVISOR_HOURS.split('–')[0]}
              onSplit={(closingAssignmentId) => handleRemoveDuty([closingAssignmentId])}
              onSwapSingle={(oldId, newId, shiftId) => handleSwapSingleDuty(oldId, newId, 'area_manager', shiftId)}
              onUnify={(employeeId, shiftId) => handleUnifyDuty(employeeId, 'area_manager', shiftId)}
              onAssignSingle={(employeeId, shiftId) => handleUnifyDuty(employeeId, 'area_manager', shiftId)}
            />
          </DutyCard>
        </div>
      )}

      {error && <p className="text-xs" style={{ color: C.error }}>{error}</p>}

      {canCancelShifts && cancellableShiftIds.length > 0 && cancelledShiftIds.length === 0 && !showCancelForm && (
        <button
          type="button"
          onClick={() => setShowCancelForm(true)}
          className="rounded-xl py-2.5 text-sm font-semibold"
          style={{ background: C.errorBg, color: C.error }}
        >
          ביטול משמרת
        </button>
      )}

      {canCancelShifts && cancellableShiftIds.length > 0 && cancelledShiftIds.length === 0 && showCancelForm && (
        <div className="flex flex-col gap-2">
          <textarea
            className="min-h-16 rounded-xl border p-2 text-xs"
            style={{ borderColor: C.border, background: C.card }}
            placeholder="סיבת הביטול (חובה)"
            value={cancelReason}
            onChange={(e) => setCancelReason(e.target.value)}
          />
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => {
                setShowCancelForm(false)
                setCancelReason('')
              }}
              className="flex-1 rounded-xl py-2 text-sm font-semibold"
              style={{ background: C.subtleBg, color: C.textMuted }}
            >
              חזרה
            </button>
            <button
              type="button"
              disabled={cancelling || !cancelReason.trim()}
              onClick={handleCancelWeek}
              className="flex-1 rounded-xl py-2 text-sm font-semibold text-white disabled:opacity-50"
              style={{ background: C.error }}
            >
              אישור ביטול
            </button>
          </div>
        </div>
      )}

      {canCancelShifts && cancelledShiftIds.length > 0 && (
        <button
          type="button"
          disabled={!isAdmin || restoring}
          title={isAdmin ? undefined : 'רק מנהל/ת מערכת יכול/ה לשחזר משמרת מבוטלת'}
          onClick={handleRestoreWeek}
          className="rounded-xl py-2.5 text-sm font-semibold text-white disabled:opacity-50"
          style={{ background: C.success }}
        >
          שחזור משמרת
        </button>
      )}
    </div>
    </EveningRolesContext.Provider>
  )
}

// Separate fetch (not part of the shared useShiftWeeksData hook, which the
// legacy page also uses and doesn't need phone numbers for).
export function useEmployeePhones() {
  const [employeePhones, setEmployeePhones] = useState<Record<string, string>>({})

  useEffect(() => {
    let isMounted = true
    supabase
      .from('employees')
      .select('id, phone')
      .then(({ data }) => {
        if (!isMounted || !data) return
        setEmployeePhones(
          Object.fromEntries(
            (data as { id: string; phone: string | null }[])
              .filter((e) => !!e.phone)
              .map((e) => [e.id, e.phone as string]),
          ),
        )
      })
    return () => {
      isMounted = false
    }
  }, [])

  return employeePhones
}

export interface UnclosedEvening {
  id: string
  week_start: string
  start_time: string
  end_time: string
}

// Closing shifts whose evening is over but that nobody has closed yet
// (waiting_for_closure, or reopened after closing). Oldest first.
export function useUnclosedEvenings(enabled: boolean) {
  const [rows, setRows] = useState<UnclosedEvening[]>([])

  useEffect(() => {
    if (!enabled) return
    let isMounted = true
    supabase
      .from('shifts_with_effective_status')
      .select('id, week_start, start_time, end_time')
      .eq('shift_type', 'closing')
      .neq('status', 'cancelled')
      .in('effective_status', ['waiting_for_closure', 'reopened'])
      .gte('week_start', EARLIEST_WEEK_START)
      .order('start_time')
      .then(({ data }) => {
        if (isMounted) setRows((data as UnclosedEvening[]) ?? [])
      })
    return () => {
      isMounted = false
    }
  }, [enabled])

  return rows
}

const unclosedDateFormatter = new Intl.DateTimeFormat('he-IL', { weekday: 'long', day: 'numeric', month: 'numeric' })

function unclosedLabel(evening: UnclosedEvening) {
  const days = Math.max(0, Math.floor((Date.now() - new Date(evening.end_time).getTime()) / 86_400_000))
  const ago = days === 0 ? 'היום' : days === 1 ? 'אתמול' : `לפני ${days} ימים`
  return `${unclosedDateFormatter.format(new Date(evening.start_time))} · ${ago}`
}

export function ShiftsPreview() {
  const { appUser, effectiveRole } = useAppUserContext()
  const [year, setYear] = useState(currentYear)
  const [compact, setCompact] = useState(false)

  const canManage = ROLES_MANAGING_SHIFTS.includes(effectiveRole)
  const isAdmin = effectiveRole === 'administrator'
  const myEmployeeId = appUser.employee_id
  const weeks = sundaysInYear(year)
    .map(toDateStr)
    .filter((w) => w >= EARLIEST_WEEK_START && w >= ARCHIVE_CUTOFF)

  const {
    shiftsByWeek,
    assignmentsByShift,
    teamByWeek,
    shiftManagers,
    dutyEligible,
    areaSupervisorEligible,
    supervisesAreaIds,
    employeeNames,
    shiftCounts,
    reload,
  } = useShiftWeeksData({ weeks, canManage, callEnsureUpcoming: true })

  const employeePhones = useEmployeePhones()

  // Past weeks always live in the archive, closed or not; the KPI below
  // points to the ones still waiting to be closed.
  const visibleWeeks = weeks.filter((w) => w >= ARCHIVE_CUTOFF)
  const unclosed = useUnclosedEvenings(canManage)
  const canSeeLegacy = SHIFTS_LEGACY_ACCESS_USER_IDS.includes(appUser.id)

  return (
    <div dir="rtl" className="min-h-svh pb-24" style={{ background: C.appBg, color: C.text }}>
      <header
        className="sticky top-0 z-10 flex items-center justify-between border-b px-4 py-3"
        style={{ background: C.card, borderColor: C.border }}
      >
        <div className="flex items-center gap-2">
          <img src="/logo.png" alt="ברבורג" className="size-9 shrink-0 rounded-full object-cover" />
          <span className="text-lg font-bold">ברבורג</span>
        </div>
        {canSeeLegacy && (
          <Link to="/shifts-legacy" className="flex items-center gap-1 text-sm font-semibold" style={{ color: C.textMuted }}>
            <ChevronLeft className="size-4" />
            גרסה קודמת
          </Link>
        )}
      </header>

      <div className="mx-auto flex max-w-xl flex-col gap-4 px-4 pt-5">
        <div className="flex items-center gap-3 rounded-2xl p-3" style={{ background: C.primaryLight }}>
          <div className="flex size-12 shrink-0 items-center justify-center rounded-xl" style={{ background: C.primary }}>
            <Calendar className="size-6 text-white" />
          </div>
          <h1 className="text-2xl font-bold" style={{ color: C.primary }}>
            משמרות
          </h1>
        </div>

        {!canManage && !!myEmployeeId && supervisesAreaIds.has(myEmployeeId) && (
          <p className="rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed" style={{ background: '#E3EDF7', color: '#1F4E79' }}>
            <b>את/ה מנהל/ת מתחם.</b> אפשר לשבץ, לפצל, להחליף ולהסיר אחראי/ת מתחם מהשבוע הנוכחי והלאה. שאר התפקידים לצפייה בלבד.
          </p>
        )}

        {canManage && unclosed.length > 0 && (
          <Link
            to="/shifts/archive?filter=unclosed"
            className="flex items-center gap-3 rounded-2xl border p-3.5"
            style={{ background: C.card, borderColor: C.accent, color: C.text }}
          >
            <div
              className="flex size-13 shrink-0 items-center justify-center rounded-xl text-2xl font-extrabold"
              style={{ background: C.warningBg, color: '#7A4A0A' }}
            >
              {unclosed.length}
            </div>
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="text-base font-extrabold">
                {unclosed.length === 1 ? 'משמרת שעברה ולא נסגרה' : 'משמרות שעברו ולא נסגרו'}
              </span>
              <span className="text-sm" style={{ color: C.textSecondary }}>
                {unclosed.length === 1 ? '' : 'הוותיקה: '}
                {unclosedLabel(unclosed[0])}
              </span>
            </div>
            <ChevronLeft className="size-5 shrink-0" style={{ color: '#7A4A0A' }} />
          </Link>
        )}

        {canManage && (
          <div className="flex items-center gap-2">
            <Link
              to="/shifts/archive"
              className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border py-2 text-center text-sm font-semibold"
              style={{ borderColor: C.border, color: C.textSecondary }}
            >
              ארכיון
              {unclosed.length > 0 && (
                <span className="rounded-full px-1.5 text-xs font-bold" style={{ background: C.warningBg, color: '#7A4A0A' }}>
                  {unclosed.length}
                </span>
              )}
            </Link>
            <Link
              to="/shifts/new"
              className="flex-1 rounded-xl py-2 text-center text-sm font-semibold text-white"
              style={{ background: C.primary }}
            >
              משמרת חדשה
            </Link>
          </div>
        )}

        <div className="flex items-center justify-between gap-2">
          <select
            className="h-10 rounded-xl border px-3 text-base font-medium"
            style={{ borderColor: C.border, background: C.card }}
            value={year}
            onChange={(e) => setYear(Number(e.target.value))}
          >
            {YEAR_OPTIONS.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>

          <div className="flex rounded-full p-1" style={{ background: C.subtleBg }}>
            <button
              type="button"
              onClick={() => setCompact(false)}
              className="rounded-full px-4 py-1.5 text-sm font-semibold transition"
              style={!compact ? { background: C.primary, color: '#fff' } : { color: C.textSecondary }}
            >
              מורחב
            </button>
            <button
              type="button"
              onClick={() => setCompact(true)}
              className="rounded-full px-4 py-1.5 text-sm font-semibold transition"
              style={compact ? { background: C.primary, color: '#fff' } : { color: C.textSecondary }}
            >
              קומפקטי
            </button>
          </div>
        </div>

        {visibleWeeks.length === 0 && <p style={{ color: C.textMuted }}>אין שבועות להצגה בשנה זו.</p>}

        {visibleWeeks.map((week) => (
          <WeekSection
            key={week}
            week={week}
            shifts={shiftsByWeek.get(week) ?? {}}
            assignmentsByShift={assignmentsByShift}
            teamByWeek={teamByWeek}
            shiftManagers={shiftManagers}
            dutyEligible={dutyEligible}
            areaSupervisorEligible={areaSupervisorEligible}
            employeeNames={employeeNames}
            shiftCounts={shiftCounts}
            employeePhones={employeePhones}
            myEmployeeId={myEmployeeId}
            compact={compact}
            canManage={canManage}
            supervisesArea={!!myEmployeeId && supervisesAreaIds.has(myEmployeeId)}
            isAdmin={isAdmin}
            onSaved={reload}
          />
        ))}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------
// Archive: past weeks, in the same cards as /shifts. Evenings still
// waiting to be closed are always on top (oldest first, whatever year is
// picked), with the close button at the top of their card.
// ---------------------------------------------------------------------

type ArchiveFilter = 'unclosed' | 'all' | 'closed'

function useClosingProgress(shiftIds: string[]) {
  const [progress, setProgress] = useState<Record<string, { counted: number; total: number }>>({})
  const key = shiftIds.join(',')

  useEffect(() => {
    if (shiftIds.length === 0) return
    let isMounted = true
    Promise.all([
      supabase.from('inventory_counts').select('shift_id').in('shift_id', shiftIds),
      supabase.from('shift_inventory_exclusions').select('shift_id').in('shift_id', shiftIds),
      supabase.from('inventory_items').select('id', { count: 'exact', head: true }).eq('active', true),
    ]).then(([countsRes, exclusionsRes, itemsRes]) => {
      if (!isMounted) return
      const tally = (rows: { shift_id: string }[] | null) => {
        const m = new Map<string, number>()
        for (const r of rows ?? []) m.set(r.shift_id, (m.get(r.shift_id) ?? 0) + 1)
        return m
      }
      const counted = tally(countsRes.data as { shift_id: string }[] | null)
      const excluded = tally(exclusionsRes.data as { shift_id: string }[] | null)
      const items = itemsRes.count ?? 0
      setProgress(
        Object.fromEntries(
          shiftIds.map((id) => [
            id,
            { counted: counted.get(id) ?? 0, total: Math.max(counted.get(id) ?? 0, items - (excluded.get(id) ?? 0)) },
          ]),
        ),
      )
    })
    return () => {
      isMounted = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  return progress
}

export function ShiftsArchivePreview() {
  const { appUser, effectiveRole } = useAppUserContext()
  const [searchParams, setSearchParams] = useSearchParams()
  const [year, setYear] = useState(currentYear)
  const [compact, setCompact] = useState(false)

  const canManage = ROLES_MANAGING_SHIFTS.includes(effectiveRole)
  const isAdmin = effectiveRole === 'administrator'
  const myEmployeeId = appUser.employee_id
  const filterParam = searchParams.get('filter')
  const filter: ArchiveFilter = filterParam === 'unclosed' || filterParam === 'closed' ? filterParam : 'all'

  const unclosed = useUnclosedEvenings(canManage)
  const unclosedWeeks = [...new Set(unclosed.map((u) => u.week_start))].filter((w) => w < ARCHIVE_CUTOFF)

  const yearWeeks = sundaysInYear(year)
    .map(toDateStr)
    .filter((w) => w >= EARLIEST_WEEK_START && w < ARCHIVE_CUTOFF)
  const weeks = [...new Set([...unclosedWeeks, ...yearWeeks])].sort()

  const {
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
    reload,
  } = useShiftWeeksData({ weeks, canManage, callEnsureUpcoming: false })
  const employeePhones = useEmployeePhones()

  const needsClosing = (w: string) => weekNeedsClosing(shiftsByWeek.get(w) ?? {})
  // Oldest unclosed first, then the rest of the picked year, newest first.
  const openWeeks = weeks.filter(needsClosing)
  const closedWeeks = yearWeeks.filter((w) => !needsClosing(w)).reverse()
  const visibleWeeks =
    filter === 'unclosed' ? openWeeks : filter === 'closed' ? closedWeeks : [...openWeeks, ...closedWeeks]

  const openClosingIds = openWeeks
    .map((w) => shiftsByWeek.get(w)?.closing?.id)
    .filter((v): v is string => !!v)
  const progress = useClosingProgress(openClosingIds)

  function setFilter(next: ArchiveFilter) {
    setSearchParams(next === 'all' ? {} : { filter: next }, { replace: true })
  }

  const chip = (value: ArchiveFilter, label: string, warn = false) => {
    const active = filter === value
    return (
      <button
        key={value}
        type="button"
        onClick={() => setFilter(value)}
        className="h-9 rounded-full border px-3.5 text-sm font-semibold"
        style={
          active
            ? warn
              ? { background: C.accent, borderColor: C.accent, color: '#2B1A02' }
              : { background: C.primary, borderColor: C.primary, color: '#fff' }
            : { background: C.card, borderColor: C.border, color: C.textSecondary }
        }
      >
        {label}
      </button>
    )
  }

  return (
    <div dir="rtl" className="min-h-svh pb-24" style={{ background: C.appBg, color: C.text }}>
      <div className="mx-auto flex max-w-xl flex-col gap-4 px-4 pt-5">
        <div className="flex items-center justify-between gap-2">
          <h1 className="text-2xl font-bold">ארכיון משמרות</h1>
          <Link to="/shifts" className="flex items-center gap-1 text-sm font-semibold" style={{ color: C.primary }}>
            חזרה למשמרות
            <ChevronLeft className="size-4" />
          </Link>
        </div>

        <div className="flex flex-wrap gap-2">
          {canManage && chip('unclosed', `לא נסגרו · ${openWeeks.length}`, true)}
          {chip('all', 'הכל')}
          {chip('closed', 'נסגרו')}
        </div>

        <div className="flex items-center justify-between gap-2">
          <select
            className="h-10 rounded-xl border px-3 text-base font-medium"
            style={{ borderColor: C.border, background: C.card }}
            value={year}
            onChange={(e) => setYear(Number(e.target.value))}
            disabled={filter === 'unclosed'}
            aria-label="שנה"
          >
            {YEAR_OPTIONS.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>

          <div className="flex rounded-full p-1" style={{ background: C.subtleBg }}>
            <button
              type="button"
              onClick={() => setCompact(false)}
              className="rounded-full px-4 py-1.5 text-sm font-semibold transition"
              style={!compact ? { background: C.primary, color: '#fff' } : { color: C.textSecondary }}
            >
              מורחב
            </button>
            <button
              type="button"
              onClick={() => setCompact(true)}
              className="rounded-full px-4 py-1.5 text-sm font-semibold transition"
              style={compact ? { background: C.primary, color: '#fff' } : { color: C.textSecondary }}
            >
              קומפקטי
            </button>
          </div>
        </div>

        {loaded && visibleWeeks.length === 0 && (
          <p style={{ color: C.textMuted }}>
            {filter === 'unclosed' ? 'כל המשמרות שעברו נסגרו.' : 'אין שבועות להצגה בשנה זו.'}
          </p>
        )}

        {visibleWeeks.map((week) => {
          const closingId = shiftsByWeek.get(week)?.closing?.id
          return (
            <WeekSection
              key={week}
              week={week}
              shifts={shiftsByWeek.get(week) ?? {}}
              assignmentsByShift={assignmentsByShift}
              teamByWeek={teamByWeek}
              shiftManagers={shiftManagers}
              dutyEligible={dutyEligible}
              areaSupervisorEligible={areaSupervisorEligible}
              employeeNames={employeeNames}
              shiftCounts={shiftCounts}
              employeePhones={employeePhones}
              myEmployeeId={myEmployeeId}
              compact={compact}
              canManage={canManage}
              supervisesArea={!!myEmployeeId && supervisesAreaIds.has(myEmployeeId)}
              isAdmin={isAdmin}
              onSaved={reload}
              closingProgress={closingId ? progress[closingId] : undefined}
              archived
            />
          )
        })}
      </div>
    </div>
  )
}
