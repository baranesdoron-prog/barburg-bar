import { useEffect, useState, type FormEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Check } from 'lucide-react'

import { supabase } from '@/lib/supabase'
import { NotificationChoice, type NotificationChoiceValue } from '@/components/NotificationChoice'
import { isChoiceValid } from '@/lib/notifications'
import { passkeysSupported } from '@/lib/passkeys'
import { C } from '@/lib/designTokens'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'

export function SignUp() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [fullName, setFullName] = useState('')
  const [phone, setPhone] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [done, setDone] = useState(false)
  // Signed straight in (no email confirmation): show the success popup over
  // the form and go into the app from it, without a second login.
  const [signedIn, setSignedIn] = useState(false)
  const navigate = useNavigate()
  // Which notification channels the admin has switched on; with none on,
  // the form is exactly as before.
  const [channels, setChannels] = useState({ email: false, whatsapp: false })
  const [notify, setNotify] = useState<NotificationChoiceValue>({ email: false, whatsapp: false, consent: false })
  const anyChannelOn = channels.email || channels.whatsapp

  useEffect(() => {
    supabase.rpc('notification_channels').then(({ data }) => {
      const row = (data as { email: boolean; whatsapp: boolean }[] | null)?.[0]
      if (row) setChannels({ email: row.email, whatsapp: row.whatsapp })
    })
  }, [])

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    if (anyChannelOn && !isChoiceValid(notify, channels.email, channels.whatsapp)) {
      setError('יש לבחור איך לקבל עדכונים על משמרות ולסמן את ההסכמה.')
      return
    }
    setSubmitting(true)

    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: {
          full_name: fullName,
          phone,
          ...(anyChannelOn
            ? {
                notify_email: channels.email && notify.email,
                notify_whatsapp: channels.whatsapp && notify.whatsapp,
                notify_consent: notify.consent,
              }
            : {}),
        },
      },
    })

    setSubmitting(false)

    if (error) {
      setError('אירעה שגיאה בהרשמה. נסה/י שוב, ואם הבעיה נמשכת פנה/י למנהל המערכת.')
      return
    }

    if (data.session) setSignedIn(true)
    else setDone(true)
  }

  const firstName = fullName.trim().split(/\s+/)[0] ?? ''
  const updatesLine =
    anyChannelOn && notify.consent && (notify.whatsapp || notify.email)
      ? `העדכונים על משמרות יגיעו ${
          notify.whatsapp && notify.email ? 'ב־WhatsApp ובאימייל' : notify.whatsapp ? 'ב־WhatsApp' : 'באימייל'
        }, כמו שבחרת`
      : null

  if (done) {
    return (
      <div className="flex min-h-svh items-center justify-center p-4">
        <Card className="w-full max-w-sm text-center">
          <CardHeader>
            <CardTitle>איזה כיף שהצטרפת אלינו!</CardTitle>
            <CardDescription>אתה יכול עכשיו להתחבר למערכת ולשבץ את עצמך!</CardDescription>
          </CardHeader>
          <CardFooter className="justify-center">
            <Button asChild>
              <Link to="/login">מעבר להתחברות</Link>
            </Button>
          </CardFooter>
        </Card>
      </div>
    )
  }

  return (
    <div className="flex min-h-svh items-center justify-center p-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="items-center text-center">
          <img src="/logo.png" alt="ברבורג" className="mb-2 size-24 rounded-full object-cover" />
          <CardTitle>הרשמה לברבורג</CardTitle>
          <CardDescription>יצירת חשבון חדש</CardDescription>
        </CardHeader>
        <form onSubmit={handleSubmit}>
          <CardContent className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label htmlFor="email">אימייל</Label>
              <Input
                id="email"
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="password">סיסמה</Label>
              <Input
                id="password"
                type="password"
                required
                minLength={6}
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="fullName">שם מלא</Label>
              <Input
                id="fullName"
                required
                autoComplete="name"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="phone">טלפון</Label>
              <Input
                id="phone"
                type="tel"
                required
                autoComplete="tel"
                placeholder="058-1234567"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
              />
            </div>
            {anyChannelOn && (
              <NotificationChoice
                emailEnabled={channels.email}
                whatsappEnabled={channels.whatsapp}
                value={notify}
                onChange={setNotify}
                whatsappTarget={channels.whatsapp ? '(למספר שלמעלה)' : null}
              />
            )}
            {error && <p className="text-destructive text-sm">{error}</p>}
          </CardContent>
          <CardFooter className="flex flex-col gap-4">
            <Button type="submit" className="w-full" disabled={submitting}>
              {submitting ? 'נרשם/ת...' : 'הרשמה'}
            </Button>
            <p className="text-muted-foreground text-sm">
              כבר יש לך חשבון? <Link to="/login" className="underline">התחברות</Link>
            </p>
          </CardFooter>
        </form>
      </Card>

      {signedIn && (
        <div dir="rtl" className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(32, 42, 38, 0.55)' }}>
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="signup-success-title"
            className="flex w-full max-w-sm flex-col items-center gap-4 rounded-[28px] px-5 pt-7 pb-5 text-center"
            style={{ background: C.card, boxShadow: '0 24px 48px rgba(23, 77, 59, 0.22)' }}
          >
            <div className="flex size-16 items-center justify-center rounded-full" style={{ background: C.successBg }}>
              <Check className="size-[30px]" strokeWidth={2.8} style={{ color: C.success }} />
            </div>
            <h2 id="signup-success-title" className="text-2xl font-extrabold" style={{ color: C.primary }}>
              נרשמת בהצלחה!
            </h2>
            <p className="text-base leading-relaxed" style={{ color: C.text }}>
              ברוך/ה הבא/ה לברבורג{firstName ? <>, <b>{firstName}</b></> : null}.
              <br />
              החשבון שלך פעיל ומוכן לשימוש.
            </p>
            <ul className="flex w-full flex-col gap-2 rounded-2xl px-3.5 py-3 text-start text-sm" style={{ background: C.subtleBg }}>
              <li>✓ אפשר להשתבץ למשמרות כבר עכשיו</li>
              {updatesLine && <li>✓ {updatesLine}</li>}
              {passkeysSupported() && <li>✓ בפעם הבאה אפשר להיכנס עם טביעת אצבע או Face ID</li>}
            </ul>
            <button
              type="button"
              autoFocus
              onClick={() => navigate('/', { replace: true })}
              className="h-[52px] w-full rounded-2xl text-[17px] font-extrabold text-white"
              style={{ background: C.primary }}
            >
              כניסה לאפליקציה
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
