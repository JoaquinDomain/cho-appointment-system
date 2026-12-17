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
    <div className="lab-ui min-h-screen bg-page text-ink">
      <SiteHeader />

      <header className="relative overflow-hidden text-center">
        {/* Photograph of the health office under a pale wash so the headline
            stays readable; it fades into the page background. */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-cover bg-center opacity-80"
          style={{ backgroundImage: "url('/hero/hero-02-facade.jpg')" }}
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-gradient-to-b from-[#e9f3ff]/10 via-[#e9f3ff]/55 to-[#e9f3ff]"
        />

        <div className="relative mx-auto max-w-[760px] px-5 pb-3 pt-8 sm:pt-10">
          <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-gradient-to-br from-[#2f8ff0] to-[#0a63c3] text-white shadow-[0_10px_22px_rgba(10,99,195,0.28)]">
            <HeartPulse className="h-8 w-8" aria-hidden="true" />
          </div>
          <h1 className="mx-auto mt-4 max-w-md text-balance text-[30px] font-extrabold leading-[1.12] tracking-[-0.02em] text-navy sm:text-[34px]">
            CHO Laboratory Appointment System
          </h1>
        </div>
      </header>

      <main className="relative mx-auto max-w-[760px] px-4 pb-28 pt-3 sm:px-6 sm:pb-32">
        <div className="flex items-start gap-3 rounded-2xl bg-white p-4 shadow-[0_8px_24px_rgba(20,74,138,0.08)]">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-brand text-white">
            <Info className="h-4 w-4" aria-hidden="true" />
          </span>
          <p className="mt-1 text-sm font-medium leading-relaxed text-navy">
            For laboratory services, please arrive on your scheduled date and time.
          </p>
        </div>

        <div className="mt-4 animate-fade-up">
          <AppointmentForm />
        </div>
      </main>

      <footer className="pointer-events-none fixed inset-x-0 bottom-0 z-30">
        <div className="relative">
          <svg
            viewBox="0 0 1440 96"
            preserveAspectRatio="none"
            aria-hidden="true"
            className="block h-[74px] w-full sm:h-[92px]"
          >
            <path
              d="M0,40 C240,84 430,8 720,30 C1010,52 1200,80 1440,28 L1440,96 L0,96 Z"
              fill="#4d9be6"
              opacity="0.55"
            />
            <path
              d="M0,58 C260,94 470,22 760,46 C1050,70 1230,86 1440,44 L1440,96 L0,96 Z"
              fill="#0a63c3"
            />
          </svg>
          <p className="absolute inset-x-0 bottom-1 flex items-center justify-center gap-1 text-[9px] font-semibold tracking-wide text-white">
            <MapPin className="h-3 w-3" aria-hidden="true" />
            City Health Office - Bacolod City
          </p>
          <span className="absolute bottom-1 right-3 text-[9px] font-semibold tracking-wide text-white/85">
            V.01
          </span>
        </div>
      </footer>
    </div>
  )
}
