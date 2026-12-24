import { useEffect, useState } from 'react'
import { FileText, Paperclip, X } from 'lucide-react'

import { supabase } from '@/lib/supabase'
import { C } from '@/lib/designTokens'
import { formatMoney } from '@/lib/purchaseOrderLabels'
import type { InventoryItem, PurchaseOrderItem } from '@/lib/types'

// Receiving an order with its supplier invoices: how much arrived, the price
// per pack as printed on the invoice (before VAT) and its discount. The
// server (receive_purchase_order_with_costs, migration 121) adds the stock
// and updates each product's weighted-average cost per stock unit, with VAT.

const VAT_RATE = 0.18

interface LineState {
  received: string
  packPrice: string
  discount: string
}

interface Invoice {
  id: string
  storage_path: string
  file_name: string
  created_at: string
}

const unitsPerPack = (item: InventoryItem | undefined) =>
  item?.unit_type === 'box' && item.units_per_box ? item.units_per_box : 1

const round2 = (n: number) => Math.round(n * 100) / 100

// Per stock unit, after discount, with VAT -- the same formula as the server.
function unitCostFrom(packPrice: number, discountPct: number, units: number) {
  return (packPrice * (1 - discountPct / 100) * (1 + VAT_RATE)) / units
}

export function useOrderInvoices(orderId: string | undefined) {
  const [invoices, setInvoices] = useState<Invoice[]>([])
  async function reload() {
    if (!orderId) return
    const { data } = await supabase
      .from('purchase_order_invoices')
      .select('id, storage_path, file_name, created_at')
      .eq('purchase_order_id', orderId)
      .order('created_at')
    setInvoices((data as Invoice[]) ?? [])
  }
  useEffect(() => {
    reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderId])
  return { invoices, reload }
}

async function openInvoice(path: string) {
  const { data, error } = await supabase.storage.from('purchase-invoices').createSignedUrl(path, 60 * 10)
  if (!error && data) window.open(data.signedUrl, '_blank', 'noopener')
}

export function InvoiceList({ invoices }: { invoices: Invoice[] }) {
  if (invoices.length === 0) return null
  return (
    <div className="flex flex-col gap-1.5">
      {invoices.map((inv) => (
        <button
          key={inv.id}
          type="button"
          onClick={() => openInvoice(inv.storage_path)}
          className="flex items-center gap-2.5 rounded-xl border px-3 py-2 text-start"
          style={{ borderColor: C.border, background: C.card }}
        >
          <FileText className="size-5 shrink-0" style={{ color: C.error }} />
          <span className="min-w-0 flex-1 truncate text-sm font-semibold" dir="auto">
            {inv.file_name}
          </span>
          <span className="text-xs underline" style={{ color: C.textSecondary }}>
            פתיחה
          </span>
        </button>
      ))}
    </div>
  )
}

export function ReceiveOrderSheet({
  orderId,
  lines,
  itemNames,
  onClose,
  onReceived,
}: {
  orderId: string
  lines: PurchaseOrderItem[]
  itemNames: Record<string, string>
  onClose: () => void
  onReceived: () => void
}) {
  const [items, setItems] = useState<Record<string, InventoryItem>>({})
  const [state, setState] = useState<Record<string, LineState>>({})
  const [uploading, setUploading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { invoices, reload: reloadInvoices } = useOrderInvoices(orderId)

  useEffect(() => {
    const ids = [...new Set(lines.map((l) => l.inventory_item_id))]
    Promise.all([
      supabase.from('inventory_items').select('*').in('id', ids),
      supabase
        .from('inventory_cost_receipts')
        .select('inventory_item_id, pack_price, discount_pct, created_at')
        .in('inventory_item_id', ids)
        .not('pack_price', 'is', null)
        .order('created_at', { ascending: false }),
    ]).then(([itemsRes, receiptsRes]) => {
      const byId = Object.fromEntries(((itemsRes.data as InventoryItem[]) ?? []).map((i) => [i.id, i]))
      setItems(byId)
      // Prefill with the last invoice price of each product, else derive it
      // from the current average cost, else from the line's own price.
      const last: Record<string, { pack_price: number; discount_pct: number }> = {}
      for (const r of (receiptsRes.data as { inventory_item_id: string; pack_price: number; discount_pct: number }[]) ?? []) {
        if (!last[r.inventory_item_id]) last[r.inventory_item_id] = r
      }
      setState(
        Object.fromEntries(
          lines.map((l) => {
            const item = byId[l.inventory_item_id]
            const prev = last[l.inventory_item_id]
            const fromAvg =
              item?.avg_cost != null ? round2((item.avg_cost * unitsPerPack(item)) / (1 + VAT_RATE)) : null
            const manual = l.unit_price ?? item?.unit_price ?? null
            const fromLine = manual != null ? manual * unitsPerPack(item) : null
            const price = prev?.pack_price ?? fromAvg ?? fromLine
            return [
              l.id,
              {
                received: String(l.quantity),
                packPrice: price != null ? String(price) : '',
                discount: prev?.discount_pct ? String(prev.discount_pct) : '',
              },
            ]
          }),
        ),
      )
    })
  }, [lines])

  const set = (lineId: string, patch: Partial<LineState>) =>
    setState((prev) => ({ ...prev, [lineId]: { ...prev[lineId], ...patch } }))

  async function handleFiles(files: FileList | null) {
    if (!files || files.length === 0) return
    setUploading(true)
    setError(null)
    for (const file of Array.from(files)) {
      const safeName = file.name.replace(/[^\w.-]+/g, '_')
      const path = `${orderId}/${Date.now()}-${safeName}`
      const { error: uploadError } = await supabase.storage.from('purchase-invoices').upload(path, file)
      if (uploadError) {
        setError(`העלאת ${file.name} נכשלה: ${uploadError.message}`)
        continue
      }
      const { error: insertError } = await supabase
        .from('purchase_order_invoices')
        .insert({ purchase_order_id: orderId, storage_path: path, file_name: file.name })
      if (insertError) setError(insertError.message)
    }
    setUploading(false)
    reloadInvoices()
  }

  let netTotal = 0
  const rows = lines.map((l) => {
    const item = items[l.inventory_item_id]
    const st = state[l.id] ?? { received: '', packPrice: '', discount: '' }
    const units = unitsPerPack(item)
    const received = Number(st.received) || 0
    const price = st.packPrice.trim() === '' ? null : Number(st.packPrice)
    const discount = Number(st.discount) || 0
    const unitCost = price != null && Number.isFinite(price) ? unitCostFrom(price, discount, units) : null
    if (price != null && Number.isFinite(price)) netTotal += (received / units) * price * (1 - discount / 100)
    const stock = item?.current_stock ?? 0
    const avgBefore = item?.avg_cost ?? null
    const avgAfter =
      unitCost == null
        ? avgBefore
        : avgBefore == null || stock <= 0
          ? unitCost
          : (stock * avgBefore + received * unitCost) / (stock + received)
    return { l, item, st, units, received, unitCost, avgBefore, avgAfter }
  })
  const invalid = rows.some(
    (r) =>
      !Number.isFinite(Number(r.st.received)) ||
      Number(r.st.received) < 0 ||
      (r.st.packPrice.trim() !== '' && !(Number(r.st.packPrice) >= 0)) ||
      Number(r.st.discount || 0) < 0 ||
      Number(r.st.discount || 0) > 100,
  )

  async function confirm() {
    setSaving(true)
    setError(null)
    const payload = rows.map((r) => ({
      line_id: r.l.id,
      received: Number(r.st.received) || 0,
      pack_price: r.st.packPrice.trim() === '' ? null : Number(r.st.packPrice),
      discount_pct: Number(r.st.discount) || 0,
    }))
    const { error: rpcError } = await supabase.rpc('receive_purchase_order_with_costs', {
      p_order_id: orderId,
      p_lines: payload,
      p_vat_rate: VAT_RATE,
    })
    setSaving(false)
    if (rpcError) {
      setError(rpcError.message)
      return
    }
    onReceived()
  }

  const field = 'h-10 w-full rounded-lg border px-2 text-center text-base font-bold tabular-nums outline-none'

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center" style={{ background: 'rgba(32,42,38,.55)' }} onClick={onClose}>
      <div
        dir="rtl"
        role="dialog"
        aria-modal="true"
        aria-labelledby="receive-title"
        className="flex max-h-[94svh] w-full max-w-xl flex-col gap-3.5 overflow-y-auto rounded-t-3xl px-4 pt-4 pb-6"
        style={{ background: C.appBg, color: C.text }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 id="receive-title" className="text-xl font-extrabold">
            קבלת סחורה
          </h2>
          <button type="button" aria-label="סגירה" onClick={onClose} className="flex size-9 items-center justify-center rounded-full">
            <X className="size-5" />
          </button>
        </div>

        <section className="flex flex-col gap-2 rounded-2xl border p-3" style={{ background: C.card, borderColor: C.border }}>
          <span className="font-extrabold">1. חשבוניות</span>
          <span className="text-xs" style={{ color: C.textSecondary }}>
            צילום או PDF. אפשר כמה חשבוניות להזמנה אחת.
          </span>
          <InvoiceList invoices={invoices} />
          <label
            className="flex h-11 cursor-pointer items-center justify-center gap-2 rounded-xl border-[1.5px] border-dashed text-sm font-bold"
            style={{ borderColor: C.primary, color: C.primary, opacity: uploading ? 0.5 : 1 }}
          >
            <Paperclip className="size-4" />
            {uploading ? 'מעלה…' : 'צילום או קובץ של חשבונית'}
            <input
              type="file"
              accept="image/*,application/pdf"
              multiple
              className="hidden"
              disabled={uploading}
              onChange={(e) => {
                handleFiles(e.target.files)
                e.target.value = ''
              }}
            />
          </label>
        </section>

        <section className="flex flex-col gap-2 rounded-2xl border p-3" style={{ background: C.card, borderColor: C.border }}>
          <div className="flex items-baseline justify-between gap-2">
            <span className="font-extrabold">2. כמויות ומחירים</span>
            <span className="text-xs" style={{ color: C.textSecondary }}>
              מחיר לפני מע״מ, כמו בחשבונית
            </span>
          </div>
          {rows.map(({ l, item, st, units, unitCost, avgBefore, avgAfter }) => (
            <div key={l.id} className="flex flex-col gap-1.5 rounded-xl border p-2.5" style={{ borderColor: C.border }}>
              <div className="flex justify-between gap-2">
                <span className="text-[15px] font-bold">{itemNames[l.inventory_item_id] ?? item?.name ?? '—'}</span>
                <span className="shrink-0 text-xs" style={{ color: C.textSecondary }}>
                  {units > 1 ? `מחיר לארגז ${units}` : 'מחיר ליחידה'}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                <label className="flex flex-col gap-0.5 text-[11px]" style={{ color: C.textSecondary }}>
                  הגיע (יח׳)
                  <input
                    type="number"
                    inputMode="decimal"
                    min={0}
                    className={field}
                    style={{ borderColor: '#CFC8BD', color: C.text }}
                    value={st.received}
                    onChange={(e) => set(l.id, { received: e.target.value })}
                  />
                </label>
                <label className="flex flex-col gap-0.5 text-[11px]" style={{ color: C.textSecondary }}>
                  {units > 1 ? 'מחיר לארגז ₪' : 'מחיר ליח׳ ₪'}
                  <input
                    type="number"
                    inputMode="decimal"
                    min={0}
                    step="0.01"
                    className={field}
                    style={{ borderColor: '#CFC8BD', color: C.text }}
                    value={st.packPrice}
                    placeholder="—"
                    onChange={(e) => set(l.id, { packPrice: e.target.value })}
                  />
                </label>
                <label className="flex flex-col gap-0.5 text-[11px]" style={{ color: C.textSecondary }}>
                  הנחה %
                  <input
                    type="number"
                    inputMode="decimal"
                    min={0}
                    max={100}
                    className={field}
                    style={{ borderColor: '#CFC8BD', color: C.text }}
                    value={st.discount}
                    placeholder="0"
                    onChange={(e) => set(l.id, { discount: e.target.value })}
                  />
                </label>
              </div>
              <span className="rounded-lg px-2 py-1 text-xs" style={{ background: C.primaryLight, color: C.primary }}>
                {unitCost == null
                  ? 'בלי מחיר: המלאי יתעדכן, העלות לא'
                  : `${units > 1 ? 'לבקבוק' : 'ליחידה'} כולל מע״מ: ${unitCost.toFixed(2)} ₪ · ממוצע ${
                      avgBefore == null ? 'חדש' : avgBefore.toFixed(2)
                    } ← ${(avgAfter ?? unitCost).toFixed(2)} ₪`}
              </span>
            </div>
          ))}
        </section>

        <section className="flex flex-col gap-1 rounded-2xl border p-3 text-sm" style={{ background: C.card, borderColor: C.border }}>
          <span className="font-extrabold">3. בדיקה מול החשבוניות</span>
          <div className="flex justify-between">
            <span>סה״כ לפני מע״מ</span>
            <b className="tabular-nums">{formatMoney(netTotal)}</b>
          </div>
          <div className="flex justify-between">
            <span>מע״מ 18%</span>
            <b className="tabular-nums">{formatMoney(netTotal * VAT_RATE)}</b>
          </div>
          <div className="flex justify-between" style={{ color: C.primary }}>
            <span>סה״כ לתשלום</span>
            <b className="tabular-nums">{formatMoney(netTotal * (1 + VAT_RATE))}</b>
          </div>
          <span className="text-xs" style={{ color: C.textSecondary }}>
            להשוות לסכום בחשבוניות. פיקדון בקבוקים לא נכלל בעלות המוצרים.
          </span>
        </section>

        {error && (
          <p className="rounded-xl px-3 py-2 text-sm" style={{ background: C.errorBg, color: C.error }}>
            {error}
          </p>
        )}

        <button
          type="button"
          disabled={saving || invalid || Object.keys(state).length === 0}
          onClick={confirm}
          className="h-13 rounded-xl text-base font-extrabold text-white disabled:opacity-50"
          style={{ background: C.primary }}
        >
          {saving ? 'שומר…' : 'אישור קבלה: עדכון מלאי ועלויות'}
        </button>
      </div>
    </div>
  )
}
