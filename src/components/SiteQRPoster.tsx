'use client'

import { useEffect, useRef, useState } from 'react'
import { QRCodeCanvas } from 'qrcode.react'
import { AlertTriangle, Download, Printer } from 'lucide-react'
import { isAdminSite } from '@/lib/appMode'
import { resolvePatientSiteUrl } from '@/lib/patient-site-url'

export default function SiteQRPoster() {
  const [originUrl, setOriginUrl] = useState<string | null>(null)
  const qrWrapRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setOriginUrl(window.location.origin)
  }, [])

  // Resolution rules live in src/lib/patient-site-url.ts (unit-tested).
  // Never guess a public URL: a missing or invalid configuration renders an
  // explicit error box instead of a QR code pointing at the wrong site.
  const resolved = resolvePatientSiteUrl({
    envUrl: process.env.NEXT_PUBLIC_PATIENT_SITE_URL,
    isAdminSite,
    origin: originUrl,
    isDev: process.env.NODE_ENV !== 'production',
  })

  const handleDownload = () => {
    const canvas = qrWrapRef.current?.querySelector('canvas') as HTMLCanvasElement | undefined
    if (canvas) {
      const link = document.createElement('a')
      link.download = 'cho-appointment-qr-poster.png'
      link.href = canvas.toDataURL()
      link.click()
    }
  }

  const handlePrint = () => {
    window.print()
  }

  return (
    <div className="card p-4 sm:p-8 max-w-2xl mx-auto my-6">
      <div className="mb-6">
        <h2 className="text-xl sm:text-2xl font-semibold text-ink mb-2">Site Access QR Code</h2>
        <p className="text-sm text-muted">Display this poster at health stations for easy patient access</p>
      </div>

      <div className="border-2 border-navy rounded-2xl p-4 sm:p-8 bg-page">
        <div className="text-center mb-6">
          <h3 className="text-2xl sm:text-3xl font-semibold text-navy mb-2">CHO Laboratory</h3>
          <h4 className="text-lg sm:text-xl font-semibold text-brand">Appointment Booking System</h4>
          <p className="text-sm text-muted mt-2">City Health Office - Bacolod City</p>
        </div>

        {resolved.ok ? (
          <>
            <div className="flex justify-center mb-6">
              <div ref={qrWrapRef} className="bg-white p-4 rounded-xl border border-line">
                <QRCodeCanvas value={resolved.url} size={256} level="H" />
              </div>
            </div>

            <div className="text-center space-y-2">
              <p className="text-base sm:text-lg font-semibold text-ink">Scan to Book Your Appointment</p>
              <p className="text-sm text-muted break-all">Visit: {resolved.url}</p>
              <div className="mt-4 p-3 bg-white border border-line rounded-xl">
                <p className="text-sm text-ink font-medium">
                  Available 24/7 • No Registration Required
                </p>
              </div>
            </div>
          </>
        ) : (
          <div
            className="flex flex-col items-center gap-3 p-6 bg-danger-surface border border-danger/40 rounded-xl text-center"
            role="alert"
          >
            <AlertTriangle className="w-8 h-8 text-danger" />
            <p className="font-semibold text-danger">Patient site URL is not configured</p>
            <p className="text-sm text-danger max-w-md break-words">{resolved.reason}</p>
          </div>
        )}
      </div>

      {resolved.ok && (
        <div className="flex flex-col sm:flex-row justify-center gap-3 sm:gap-4 mt-6">
          <button
            onClick={handleDownload}
            className="btn btn-primary btn-lg"
          >
            <Download className="w-5 h-5" />
            Download Poster
          </button>
          <button
            onClick={handlePrint}
            className="btn btn-secondary btn-lg"
          >
            <Printer className="w-5 h-5" />
            Print Poster
          </button>
        </div>
      )}
    </div>
  )
}
