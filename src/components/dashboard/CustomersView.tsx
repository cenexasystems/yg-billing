import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Copy, Download, MessageCircle, RefreshCw, Search, Users } from 'lucide-react'
import { isSupabaseConfigured, supabase } from '../../lib/supabase'
import { formatPhoneForDisplay, normalizePhone, toWhatsAppUrl } from '../../lib/phone'
import { buildCsv, downloadCsvFile } from '../../lib/csv'
import { formatCurrency } from '../../lib/retail'
import { branchLabel } from '../../lib/branchTheme'
import { getBranchProfile } from '../../lib/branchProfile'
import { BRAND_WEBSITE } from '../../lib/brand'
import { POS_BRANCHES, type PosBranch } from '../../store/store'

/**
 * Customers of one shop, one row per mobile number, for sending offers
 * (e.g. a Christmas offer to everyone who bought fireworks).
 */

type Customer = {
  phone: string          // 91XXXXXXXXXX
  name: string
  bills: number
  spent: number
  first: string          // ISO date
  last: string           // ISO date
}

const PAGE = 1000
const MESSAGE_KEY = 'yg_customer_offer_message'
const SENT_KEY = (branch: string) => `yg_customer_offer_sent_${branch}`

const defaultMessage = () => {
  const p = getBranchProfile('pos3')
  return `🎄 *Merry Christmas from ${p.name || 'YG ENTERPRISES'}!* 🎄

Thank you for shopping with us this Diwali. As a valued customer, enjoy a special Christmas offer on our Christmas collection - trees, stars, lights, decorations and gifts.

📍 ${p.address}
📞 ${p.phone}
🌐 ${BRAND_WEBSITE}

Visit us soon. Wishing you and your family a joyful Christmas! ✨`
}

const readJson = <T,>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

const isWalkIn = (name: string) => !name.trim() || /walk[\s-]*in/i.test(name)

/** Every bill (and advance order) of a shop, a page at a time, merged by mobile number. */
async function loadCustomers(branch: PosBranch): Promise<Customer[]> {
  const rows: Array<{ customer_name: string | null; phone: string | null; created_at: string; total: number | null }> = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('orders')
      .select('customer_name, phone, created_at, total, order_type')
      .eq('branch', branch)
      .neq('order_type', 'online_request')
      .not('phone', 'is', null)
      .order('created_at', { ascending: true })
      .range(from, from + PAGE - 1)
    if (error) throw error
    rows.push(...(data || []))
    if (!data || data.length < PAGE) break
  }
  const { data: advance } = await supabase
    .from('advance_orders')
    .select('customer_name, phone, created_at, total_amount, status')
    .eq('branch', branch)
    .neq('status', 'completed') // completed ones already have a bill above
  for (const a of advance || []) {
    rows.push({ customer_name: a.customer_name, phone: a.phone, created_at: a.created_at, total: Number(a.total_amount) || 0 })
  }

  const byPhone = new Map<string, Customer>()
  for (const r of rows) {
    const phone = normalizePhone(String(r.phone || ''))
    if (!phone) continue
    const name = String(r.customer_name || '').trim()
    const c = byPhone.get(phone)
    if (!c) {
      byPhone.set(phone, { phone, name: isWalkIn(name) ? '' : name, bills: 1, spent: Number(r.total) || 0, first: r.created_at, last: r.created_at })
      continue
    }
    c.bills += 1
    c.spent += Number(r.total) || 0
    if (r.created_at < c.first) c.first = r.created_at
    if (r.created_at >= c.last) {
      c.last = r.created_at
      if (!isWalkIn(name)) c.name = name // latest real name wins
    } else if (!c.name && !isWalkIn(name)) {
      c.name = name
    }
  }
  return Array.from(byPhone.values()).sort((a, b) => b.last.localeCompare(a.last))
}

const day = (iso: string) => new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })

export default function CustomersView({ defaultBranch = 'pos2' }: { defaultBranch?: PosBranch }) {
  const [shop, setShop] = useState<PosBranch>(defaultBranch)
  const [customers, setCustomers] = useState<Customer[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [search, setSearch] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [message, setMessage] = useState<string>(() => readJson(MESSAGE_KEY, '') || defaultMessage())
  const [sent, setSent] = useState<Record<string, string>>(() => readJson(SENT_KEY(defaultBranch), {}))
  const [notice, setNotice] = useState('')

  const load = useCallback(async () => {
    if (!isSupabaseConfigured) return
    setLoading(true)
    setError('')
    try {
      setCustomers(await loadCustomers(shop))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load customers')
    } finally {
      setLoading(false)
    }
  }, [shop])

  useEffect(() => { void load() }, [load])
  useEffect(() => { setSent(readJson(SENT_KEY(shop), {})) }, [shop])
  useEffect(() => {
    try { localStorage.setItem(MESSAGE_KEY, JSON.stringify(message)) } catch { /* storage unavailable */ }
  }, [message])

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase()
    const qDigits = q.replace(/\D/g, '')
    return customers.filter((c) => {
      if (from && c.last.slice(0, 10) < from) return false
      if (to && c.first.slice(0, 10) > to) return false
      if (!q) return true
      return c.name.toLowerCase().includes(q) || (qDigits.length >= 3 && c.phone.includes(qDigits))
    })
  }, [customers, search, from, to])

  const flash = (text: string) => { setNotice(text); window.setTimeout(() => setNotice(''), 2500) }

  const markSent = (phone: string) => {
    const next = { ...sent, [phone]: new Date().toISOString() }
    setSent(next)
    try { localStorage.setItem(SENT_KEY(shop), JSON.stringify(next)) } catch { /* storage unavailable */ }
  }

  const sendOne = (c: Customer) => {
    const text = c.name ? message.replace(/^(.*)$/m, `Dear ${c.name},\n\n$1`) : message
    window.open(toWhatsAppUrl(c.phone, text), '_blank', 'noopener,noreferrer')
    markSent(c.phone)
  }

  const exportCsv = () => {
    const csv = buildCsv(
      ['Name', 'Mobile', 'Bills', 'Total Spent', 'First Purchase', 'Last Purchase', 'Offer Sent'],
      shown.map((c) => [c.name || 'Customer', `+${c.phone}`, c.bills, c.spent.toFixed(2), day(c.first), day(c.last), sent[c.phone] ? day(sent[c.phone]) : '']),
    )
    downloadCsvFile(`${branchLabel(shop).replace(/[^A-Za-z]+/g, '-')}-customers.csv`, csv)
  }

  const copyNumbers = async () => {
    try {
      await navigator.clipboard.writeText(shown.map((c) => `+${c.phone}`).join('\n'))
      flash(`Copied ${shown.length} numbers`)
    } catch {
      flash('Copy failed - use Download CSV instead')
    }
  }

  const sentCount = shown.filter((c) => sent[c.phone]).length

  return (
    <div className="space-y-4 p-3 sm:p-4 md:p-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-[20px] font-black text-[#7A1220]"><Users size={20} /> Customers</h2>
          <p className="text-[12px] font-medium text-gray-500">Everyone who bought from a shop with a mobile number, for sending offers.</p>
        </div>
        <label className="text-[11px] font-bold text-gray-600">
          Customers of
          <select value={shop} onChange={(e) => setShop(e.target.value as PosBranch)}
            className="ml-2 h-10 rounded-xl border border-gray-200 bg-white px-3 text-sm font-bold">
            {POS_BRANCHES.map((b) => <option key={b} value={b}>{branchLabel(b)}</option>)}
          </select>
        </label>
      </div>

      {/* Offer message */}
      <div className="rounded-2xl border border-gray-200 bg-white p-4 shadow-sm">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="text-[11px] font-black uppercase tracking-wider text-gray-600">Offer message</span>
          <button type="button" onClick={() => setMessage(defaultMessage())} className="text-[11px] font-bold text-[#7A1220] hover:underline">Reset to Christmas offer</button>
        </div>
        <textarea value={message} onChange={(e) => setMessage(e.target.value)} rows={8}
          className="w-full rounded-xl border border-gray-200 bg-[#FBFAF6] p-3 text-[13px] font-medium outline-none focus:border-[#7A1220]" />
        <p className="mt-1 text-[11px] text-gray-500">Each customer's name is added at the top ("Dear Ravi,") when it is known.</p>
      </div>

      {/* Filters and bulk actions */}
      <div className="flex flex-wrap items-end gap-2">
        <label className="relative min-w-[200px] flex-1">
          <Search size={15} className="absolute left-3 top-3 text-gray-400" />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search name or mobile"
            className="h-10 w-full rounded-xl border border-gray-200 bg-white pl-9 pr-3 text-sm font-bold outline-none focus:border-[#7A1220]" />
        </label>
        <label className="text-[10px] font-bold uppercase text-gray-500">Bought from
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="mt-0.5 block h-10 rounded-xl border border-gray-200 bg-white px-2 text-sm font-bold" />
        </label>
        <label className="text-[10px] font-bold uppercase text-gray-500">to
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="mt-0.5 block h-10 rounded-xl border border-gray-200 bg-white px-2 text-sm font-bold" />
        </label>
        <button type="button" onClick={exportCsv} disabled={!shown.length} className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-[#7A1220] px-3 text-xs font-black text-white disabled:opacity-50"><Download size={14} /> Download CSV</button>
        <button type="button" onClick={() => void copyNumbers()} disabled={!shown.length} className="inline-flex h-10 items-center gap-1.5 rounded-xl border border-gray-300 bg-white px-3 text-xs font-black text-gray-700 disabled:opacity-50"><Copy size={14} /> Copy all numbers</button>
        <button type="button" onClick={() => void load()} className="inline-flex h-10 items-center gap-1.5 rounded-xl border border-gray-300 bg-white px-3 text-xs font-black text-gray-700"><RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Refresh</button>
      </div>

      <div className="flex flex-wrap gap-4 text-[12px] font-bold text-gray-600">
        <span>{shown.length} customers</span>
        <span>Total spent {formatCurrency(shown.reduce((s, c) => s + c.spent, 0))}</span>
        <span className="text-emerald-700">Offer sent to {sentCount} of {shown.length}</span>
        {notice && <span className="text-[#7A1220]">{notice}</span>}
      </div>
      {error && <p className="rounded-xl bg-red-50 p-3 text-sm font-bold text-red-600">{error}</p>}

      <div className="overflow-x-auto rounded-2xl border border-gray-200 bg-white shadow-sm">
        <table className="w-full min-w-[640px] text-left text-[13px]">
          <thead className="bg-[#F9FAFB] text-[10px] uppercase tracking-wider text-gray-600">
            <tr>
              <th className="px-4 py-3">Name</th>
              <th className="px-4 py-3">Mobile</th>
              <th className="px-4 py-3 text-center">Bills</th>
              <th className="px-4 py-3 text-right">Total Spent</th>
              <th className="px-4 py-3">Last Purchase</th>
              <th className="px-4 py-3 text-center">Send Offer</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {shown.map((c) => (
              <tr key={c.phone} className="hover:bg-gray-50/60">
                <td className="px-4 py-2.5 font-bold text-[#111111]">{c.name || <span className="font-medium text-gray-400">No name</span>}</td>
                <td className="px-4 py-2.5 text-gray-700">{formatPhoneForDisplay(c.phone)}</td>
                <td className="px-4 py-2.5 text-center font-bold">{c.bills}</td>
                <td className="px-4 py-2.5 text-right font-bold">{formatCurrency(c.spent)}</td>
                <td className="px-4 py-2.5 text-gray-600">{day(c.last)}</td>
                <td className="px-4 py-2.5 text-center">
                  <button type="button" onClick={() => sendOne(c)}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-black ${sent[c.phone] ? 'bg-emerald-50 text-emerald-700' : 'bg-[#25D366] text-white hover:bg-[#1da851]'}`}
                    title={sent[c.phone] ? `Sent on ${day(sent[c.phone])} - tap to send again` : 'Open WhatsApp with the offer'}>
                    <MessageCircle size={13} /> {sent[c.phone] ? 'Sent ✓' : 'WhatsApp'}
                  </button>
                </td>
              </tr>
            ))}
            {!loading && shown.length === 0 && (
              <tr><td colSpan={6} className="px-4 py-10 text-center font-bold text-gray-400">No customers with a mobile number</td></tr>
            )}
            {loading && (
              <tr><td colSpan={6} className="px-4 py-10 text-center font-bold text-gray-400">Loading customers…</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}
