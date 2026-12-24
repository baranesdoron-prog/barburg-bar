import { useEffect, useState, type FormEvent } from 'react'

import { supabase } from '@/lib/supabase'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import type { InventoryItem, InventoryUnitType, ProductCategory, Supplier } from '@/lib/types'

const selectClass =
  'border-input flex h-9 w-full rounded-md border bg-transparent px-3 py-1 text-base shadow-xs outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] md:text-sm'

interface ProductFormProps {
  item: InventoryItem | null
  suppliers: Supplier[]
  categories: ProductCategory[]
  onSaved: () => void
  onCancel: () => void
}

export function ProductForm({ item, suppliers, categories, onSaved, onCancel }: ProductFormProps) {
  const [name, setName] = useState(item?.name ?? '')
  const [unit, setUnit] = useState(item?.unit ?? '')
  const [categoryId, setCategoryId] = useState(item?.category_id ?? '')
  const [vendor, setVendor] = useState(item?.vendor ?? '')
  const [sku, setSku] = useState(item?.sku ?? '')
  const [supplierId, setSupplierId] = useState(item?.supplier_id ?? '')
  const [unitType, setUnitType] = useState<InventoryUnitType>(item?.unit_type ?? 'single')
  const [unitsPerBox, setUnitsPerBox] = useState(item?.units_per_box?.toString() ?? '')
  const [unitPrice, setUnitPrice] = useState(item?.unit_price?.toString() ?? '')
  const [minimumQuantity, setMinimumQuantity] = useState(item?.minimum_quantity?.toString() ?? '')
  const [idealQuantity, setIdealQuantity] = useState(item?.ideal_quantity?.toString() ?? '')
  const [imageUrl, setImageUrl] = useState(item?.image_url ?? null)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const selectedCategory = categories.find((c) => c.id === categoryId)
  const categoryDefaultSupplier = selectedCategory?.default_supplier_id
    ? suppliers.find((s) => s.id === selectedCategory.default_supplier_id)
    : undefined

  async function handleImageChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return

    setUploading(true)
    setError(null)

    const path = `${crypto.randomUUID()}-${file.name}`
    const { error: uploadError } = await supabase.storage.from('inventory-images').upload(path, file)

    setUploading(false)

    if (uploadError) {
      setError(uploadError.message)
      return
    }

    const { data } = supabase.storage.from('inventory-images').getPublicUrl(path)
    setImageUrl(data.publicUrl)
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)

    if (!name.trim()) {
      setError('יש להזין שם מוצר')
      return
    }

    if (unitType === 'box' && !unitsPerBox) {
      setError('יש להזין כמות יחידות בקופסה')
      return
    }

    if (minimumQuantity && idealQuantity && Number(idealQuantity) < Number(minimumQuantity)) {
      setError('הכמות האידיאלית לא יכולה להיות קטנה מכמות המינימום')
      return
    }

    setSubmitting(true)

    const payload = {
      name: name.trim(),
      unit: unit.trim() || null,
      category_id: categoryId || null,
      vendor: vendor.trim() || null,
      sku: sku.trim() || null,
      supplier_id: supplierId || null,
      unit_type: unitType,
      units_per_box: unitType === 'box' ? Number(unitsPerBox) : null,
      unit_price: unitPrice ? Number(unitPrice) : null,
      minimum_quantity: minimumQuantity ? Number(minimumQuantity) : null,
      ideal_quantity: idealQuantity ? Number(idealQuantity) : null,
      image_url: imageUrl,
    }

    const { error: saveError } = item
      ? await supabase.from('inventory_items').update(payload).eq('id', item.id)
      : await supabase.from('inventory_items').insert(payload)

    setSubmitting(false)

    if (saveError) {
      setError(saveError.message)
      return
    }

    onSaved()
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{item ? 'עריכת מוצר' : 'הוספת מוצר'}</CardTitle>
      </CardHeader>
      <form onSubmit={handleSubmit}>
        <CardContent className="flex flex-col gap-4">
          {item && (
            <p className="text-muted-foreground text-sm">
              מלאי נוכחי: {item.current_stock}
              {item.unit && ` ${item.unit}`}
            </p>
          )}

          <div className="flex flex-col gap-2">
            <Label htmlFor="product-name">שם המוצר</Label>
            <Input id="product-name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="product-category">קטגוריה</Label>
            <select
              id="product-category"
              className={selectClass}
              value={categoryId}
              onChange={(e) => setCategoryId(e.target.value)}
            >
              <option value="">— ללא —</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="product-vendor">יצרן/מותג</Label>
            <Input id="product-vendor" value={vendor} onChange={(e) => setVendor(e.target.value)} />
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="product-sku">מק"ט</Label>
            <Input id="product-sku" value={sku} onChange={(e) => setSku(e.target.value)} />
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="product-supplier">ספק</Label>
            <select
              id="product-supplier"
              className={selectClass}
              value={supplierId}
              onChange={(e) => setSupplierId(e.target.value)}
            >
              <option value="">
                {categoryDefaultSupplier ? `— לפי קטגוריה (${categoryDefaultSupplier.name}) —` : '— ללא —'}
              </option>
              {suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            {!supplierId && categoryDefaultSupplier && (
              <p className="text-muted-foreground text-xs">
                המוצר יורש את הספק מהקטגוריה. בחירת ספק כאן תבטל את הירושה.
              </p>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="product-unit">יחידת מידה (לא חובה)</Label>
            <Input id="product-unit" value={unit} onChange={(e) => setUnit(e.target.value)} />
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="product-unit-type">סוג יחידה</Label>
            <select
              id="product-unit-type"
              className={selectClass}
              value={unitType}
              onChange={(e) => setUnitType(e.target.value as InventoryUnitType)}
            >
              <option value="single">בודד</option>
              <option value="box">קופסה</option>
            </select>
          </div>

          {unitType === 'box' && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="product-units-per-box">כמות יחידות בקופסה</Label>
              <Input
                id="product-units-per-box"
                type="number"
                min={1}
                value={unitsPerBox}
                onChange={(e) => setUnitsPerBox(e.target.value)}
              />
            </div>
          )}

          {item && <ProductCostSummary item={item} />}

          <div className="flex flex-col gap-2">
            <Label htmlFor="product-price">{item?.avg_cost != null ? 'מחיר ידני ליחידה (גיבוי, כשאין עלות מחשבוניות)' : 'מחיר ליחידה (לא חובה)'}</Label>
            <Input
              id="product-price"
              type="number"
              step="0.01"
              value={unitPrice}
              onChange={(e) => setUnitPrice(e.target.value)}
            />
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="product-minimum">כמות מינימום</Label>
            <Input
              id="product-minimum"
              type="number"
              min={0}
              value={minimumQuantity}
              onChange={(e) => setMinimumQuantity(e.target.value)}
            />
            <p className="text-muted-foreground text-xs">
              כשהמלאי יורד מתחת לכמות הזו, סגירת המשמרת יוצרת הזמנת רכש. בלי מינימום המוצר לא מוזמן אוטומטית.
            </p>
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="product-ideal">כמות אידיאלית (לא חובה)</Label>
            <Input
              id="product-ideal"
              type="number"
              min={0}
              value={idealQuantity}
              onChange={(e) => setIdealQuantity(e.target.value)}
            />
            <p className="text-muted-foreground text-xs">
              עד כמה להשלים בהזמנה. אם ריק, מזמינים עד כמות המינימום (מעוגל לקופסאות שלמות).
            </p>
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="product-image">תמונה (לא חובה)</Label>
            {imageUrl && <img src={imageUrl} alt={name} className="h-24 w-24 rounded-md object-cover" />}
            <Input id="product-image" type="file" accept="image/*" onChange={handleImageChange} disabled={uploading} />
            {uploading && <p className="text-muted-foreground text-sm">מעלה תמונה...</p>}
          </div>

          {error && <p className="text-destructive text-sm">{error}</p>}
        </CardContent>
        <CardFooter className="flex gap-2">
          <Button type="submit" disabled={submitting || uploading} className="flex-1">
            שמירה
          </Button>
          <Button type="button" variant="outline" className="flex-1" onClick={onCancel}>
            ביטול
          </Button>
        </CardFooter>
      </form>
    </Card>
  )
}

interface CostReceipt {
  created_at: string
  received_quantity: number
  pack_price: number | null
  discount_pct: number
  units_per_pack: number
  unit_cost: number | null
}

const receiptDate = new Intl.DateTimeFormat('he-IL', { day: 'numeric', month: 'numeric', year: '2-digit' })

// Average cost from received invoices (migration 121) and the last receipts.
function ProductCostSummary({ item }: { item: InventoryItem }) {
  const [receipts, setReceipts] = useState<CostReceipt[]>([])
  useEffect(() => {
    supabase
      .from('inventory_cost_receipts')
      .select('created_at, received_quantity, pack_price, discount_pct, units_per_pack, unit_cost')
      .eq('inventory_item_id', item.id)
      .order('created_at', { ascending: false })
      .limit(5)
      .then(({ data }) => setReceipts((data as CostReceipt[]) ?? []))
  }, [item.id])

  if (item.avg_cost == null && receipts.length === 0) return null
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border p-3 text-sm">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-semibold">עלות ממוצעת ליחידה (כולל מע״מ)</span>
        <b className="text-lg">{item.avg_cost != null ? `${Number(item.avg_cost).toFixed(2)} ₪` : '—'}</b>
      </div>
      {receipts.map((r, i) => (
        <div key={i} className="text-muted-foreground flex justify-between gap-2 text-xs">
          <span>
            {receiptDate.format(new Date(r.created_at))} · התקבלו {r.received_quantity}
            {r.pack_price != null &&
              ` · ${r.pack_price} ₪ ${r.units_per_pack > 1 ? `לארגז ${r.units_per_pack}` : 'ליח׳'} לפני מע״מ${r.discount_pct ? `, הנחה ${r.discount_pct}%` : ''}`}
          </span>
          <span>{r.unit_cost != null ? `${Number(r.unit_cost).toFixed(2)} ₪` : 'בלי מחיר'}</span>
        </div>
      ))}
    </div>
  )
}
