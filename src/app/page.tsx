import { redirect } from 'next/navigation'
import { HeartPulse, MapPin, Info } from 'lucide-react'
import SiteHeader from '@/components/SiteHeader'
import AppointmentForm from '@/components/AppointmentForm'
import { isAdminSite } from '@/lib/appMode'

// The calendar and birthday limits derive from "today". Render per request so
// the served HTML always carries current dates — a statically-prerendered copy
// goes stale and its calendar grid no longer matches what the browser computes,
// which breaks hydration of the date picker.
export const dynamic = 'force-dynamic'

export default function Home() {
  if (isAdminSite) {
    redirect('/admin')
  }

  return (
    <div className="min-h-screen bg-page text-ink">
      <SiteHeader />

      <header className="bg-navy text-white border-b border-navy">
        <div className="absolute inset-0 hidden" aria-hidden="true" />
        <div
          className="absolute inset-x-0 bottom-0 hidden"
          aria-hidden="true"
        />

        <div className="max-w-[800px] mx-auto px-5 sm:px-6 pt-8 sm:pt-10 pb-8 sm:pb-10">
          <div className="w-12 h-12 sm:w-14 sm:h-14 mx-auto rounded-2xl bg-white/10 border border-white/20 flex items-center justify-center mb-4">
            <HeartPulse className="w-6 h-6 sm:w-7 sm:h-7" />
          </div>
          <h1 className="text-2xl sm:text-3xl lg:text-[34px] font-semibold leading-[1.15] tracking-tight text-balance text-center">
            CHO Laboratory Appointment System
          </h1>
        </div>
      </header>

      <main className="relative z-10 max-w-[800px] mx-auto px-4 sm:px-6 pb-12 pt-6">
        <div className="flex gap-3 p-4 card">
          <Info className="w-5 h-5 mt-0.5 shrink-0 text-brand" aria-hidden="true" />
          <p className="text-sm leading-relaxed text-ink">
            For laboratory services, please arrive on your scheduled date and time.
          </p>
        </div>

        <div className="mt-6 animate-fade-up">
          <AppointmentForm />
        </div>
      </main>

      <footer className="max-w-[800px] mx-auto px-4 sm:px-6 pb-10 pt-6 border-t border-line">
        <p className="inline-flex items-center gap-1.5 text-sm text-muted">
          <MapPin className="w-4 h-4 shrink-0" />
          City Health Office &middot; Bacolod City
        </p>
      </footer>
    </div>
  )
}
