export type AppRole =
  | 'administrator'
  | 'shift_manager'
  | 'bartender'
  | 'customer'

export type AppUserStatus = 'pending_approval' | 'approved' | 'suspended'

export interface AppUser {
  id: string
  role: AppRole | null
  status: AppUserStatus
  employee_id: string | null
  approved_by: string | null
  approved_at: string | null
  created_at: string
  updated_at: string
  onboarding_seen_at: string | null
  // Only these people may cancel (or restore) an evening -- set in the
  // database, not from the app (migration 120).
  can_cancel_shifts: boolean
}

export interface AppSettings {
  id: boolean
  onboarding_wizard_enabled: boolean
  onboarding_wizard_frequency: 'first_login' | 'every_login'
  shift_emails_enabled: boolean
  shift_email_bcc: string[]
  shift_whatsapp_enabled: boolean
  reminder_days_before: number
  reminder_time: string
  whatsapp_webhook_last_at: string | null
  updated_at: string
}

export interface RoleDelegation {
  id: string
  app_user_id: string
  delegated_role: AppRole
  starts_on: string
  ends_on: string
  granted_by: string | null
  created_at: string
}

export type EmployeeInviteStatus = 'pending' | 'claimed' | 'cancelled'

export interface EmployeeInvite {
  id: string
  email: string
  role: AppRole
  employee_id: string | null
  status: EmployeeInviteStatus
  invited_by: string
  claimed_by: string | null
  claimed_at: string | null
  created_at: string
}

export type ShiftStatus = 'draft' | 'published' | 'completed' | 'cancelled' | 'reopened'

export type EffectiveShiftStatus =
  | 'draft'
  | 'published'
  | 'active'
  | 'waiting_for_closure'
  | 'completed'
  | 'cancelled'
  | 'reopened'

export type ShiftType = 'opening' | 'closing'

export interface Shift {
  id: string
  start_time: string
  end_time: string
  week_start: string
  shift_type: ShiftType
  shift_manager_id: string | null
  notes: string | null
  status: ShiftStatus
  required_staff_count: number | null
  cancellation_reason: string | null
  created_by: string
  created_at: string
  updated_at: string
  effective_status: EffectiveShiftStatus
  assigned_count: number
  // Last "שליחת תזכורת לצוות" (migration 116); absent before it's applied.
  team_reminder_sent_at?: string | null
  team_reminder_sent_by_name?: string | null
}

export interface ShiftManagerAssignment {
  week_start: string
  employee_id: string
  assigned_by: string | null
  assigned_at: string
}

// 'bar_manager' rows are a read-side mirror only (written exclusively by
// set_weekly_shift_manager()) -- shift_manager_id / shift_manager_assignments
// remain the real source of truth for who's bar manager each week.
export type ShiftAssignmentRole = 'bartender' | 'area_manager' | 'area_supervisor' | 'bar_manager'

export interface ShiftAssignment {
  id: string
  shift_id: string
  employee_id: string
  assignment_role: ShiftAssignmentRole
  created_at: string
}

export type ReplacementRequestStatus = 'pending' | 'approved' | 'rejected'

export interface ReplacementRequest {
  id: string
  shift_assignment_id: string
  requested_by: string
  reason: string | null
  substitute_employee_id: string | null
  status: ReplacementRequestStatus
  reviewed_by: string | null
  reviewed_at: string | null
  review_note: string | null
  created_at: string
}

export type AttendanceStatus = 'present' | 'absent' | 'late'

export interface AttendanceRecord {
  id: string
  shift_assignment_id: string
  status: AttendanceStatus
  note: string | null
  recorded_by: string
  created_at: string
  updated_at: string
}

export type JournalCategory =
  | 'equipment_issue'
  | 'broken_equipment'
  | 'items_missing'
  | 'special_event'
  | 'improvement_suggestion'
  | 'positive_feedback'
  | 'general_note'

export interface JournalEntry {
  id: string
  shift_id: string
  category: JournalCategory
  description: string
  quantity: number | null
  requires_follow_up: boolean
  photo_url: string | null
  author: string
  created_at: string
}

export type InventoryUnitType = 'single' | 'box'

export interface ProductCategory {
  id: string
  name: string
  default_supplier_id: string | null
  sort_order: number
}

export interface InventoryItem {
  id: string
  name: string
  unit: string | null
  category_id: string | null
  vendor: string | null
  sku: string | null
  supplier_id: string | null
  unit_type: InventoryUnitType
  units_per_box: number | null
  unit_price: number | null
  // Weighted-average cost per stock unit with VAT, from received invoices
  // (migration 121); null until the first priced receipt.
  avg_cost?: number | null
  minimum_quantity: number | null
  ideal_quantity: number | null
  current_stock: number
  image_url: string | null
  active: boolean
  created_at: string
  updated_at: string
  display_order: number | null
}

export interface InventoryItemWithStock extends InventoryItem {
  latest_counted_quantity: number | null
  latest_counted_at: string | null
  is_low_stock: boolean
  resolved_supplier_id: string | null
}

export interface InventoryCount {
  id: string
  shift_id: string
  inventory_item_id: string
  quantity_counted: number
  kept_as_stock: boolean
  recorded_by: string
  created_at: string
  updated_at: string
}

export interface ShiftReportRow {
  id: string
  shift_id: string
  generated_by: string
  generated_at: string
  updated_at: string | null
  updated_by: string | null
  snapshot: {
    shift: Shift
    attendance: {
      employee_id: string
      employee_name: string
      status: AttendanceStatus | null
      note: string | null
      role: ShiftAssignmentRole
    }[]
    journal_entries: {
      category: JournalCategory
      description: string
      quantity: number | null
      requires_follow_up: boolean
      author_id: string
      created_at: string
    }[]
    inventory_counts: {
      item_name: string
      unit: string | null
      quantity_counted: number
      // Kept at the current stock with "כמו במלאי" instead of counted.
      // Missing on reports from before this existed, and after a correction.
      kept_as_stock?: boolean
      previous_quantity: number | null
      // Goods received between the previous count and this one.
      received_quantity?: number | null
      unit_price: number | null
      used_quantity: number | null
      cost: number | null
    }[]
  }
}

export interface Supplier {
  id: string
  name: string
  bar_contact_name: string | null
  bar_contact_phone: string | null
  supplier_contact_name: string | null
  supplier_contact_phone: string | null
  email: string | null
  notes: string | null
  average_delivery_days: number | null
  active: boolean
  created_at: string
  updated_at: string
}

export type PurchaseOrderStatus = 'draft' | 'ordered' | 'received' | 'cancelled'

export interface PurchaseOrder {
  id: string
  order_number: string
  supplier_id: string
  status: PurchaseOrderStatus
  notes: string | null
  created_by: string
  created_from_shift_id: string | null
  ordered_at: string | null
  received_at: string | null
  created_at: string
  updated_at: string
}

export interface PurchaseOrderItem {
  id: string
  purchase_order_id: string
  inventory_item_id: string
  quantity: number
  unit_price: number | null
  created_at: string
}

export interface WeeklyChecklistItem {
  id: string
  week_start: string
  sort_order: number
  title: string
  due_date: string
  is_optional: boolean
  completed: boolean
  completed_by: string | null
  completed_at: string | null
  created_at: string
}

export interface WeeklyChecklistSubtask {
  id: string
  checklist_item_id: string
  title: string
  completed: boolean
  completed_by: string | null
  completed_at: string | null
  source_journal_entry_id: string | null
  created_at: string
}
