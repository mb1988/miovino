import { Camera, ImageUp, KeyRound, Loader2, Plus, Wine as WineIcon } from 'lucide-react'
import { t } from '../lib/i18n'
import { useRef, useState } from 'react'
import { WasItThatBottle } from '../components/WasItThatBottle'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { Bottle, Button, PageHeader } from '../components/ui'
import { addBottles, logDrunk, updateWine } from '../lib/db'
import { useCellar } from '../lib/hooks'
import { matchCellar } from '../lib/match'
import type { LabelResult } from '../lib/scanner'
import { useCanScan } from '../lib/sync'
import type { WineWithBottles } from '../lib/types'
import { labelToDraft } from './EditWinePage'
import { LiveCamera } from '../components/LiveCamera'

type Phase = { k: 'idle' } | { k: 'reading'; preview: string } | { k: 'error'; msg: string; preview?: string } | { k: 'matched'; result: LabelResult; thumb: Blob; matches: WineWithBottles[]; preview: string }

export default function ScanPage() {
  const canScan = useCanScan()
  const cellar = useCellar()
  const nav = useNavigate()
  // Arriving from the barcode scanner with a code nobody knows yet: attach it to whatever wine this becomes.
  const barcode = (useLocation().state as { barcode?: string } | null)?.barcode
  const withBarcode = (s: ReturnType<typeof labelToDraft>) => (barcode ? { ...s, draft: { ...s.draft, barcode } } : s)
  const [camOpen, setCamOpen] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const [phase, setPhase] = useState<Phase>({ k: 'idle' })
  const [asking, setAsking] = useState<WineWithBottles>()
  const busy = useRef(false) // a double tap must not log two bottles

  /** Another bottle of a wine you have, drunk without ever being in the cellar. */
  const drank = async (w: WineWithBottles) => {
    if (busy.current) return
    busy.current = true
    try {
      if (barcode) await updateWine(w.id, { barcode })
      const { tastingId } = await logDrunk(w.id)
      nav(`/wine/${w.id}/drink?tasting=${tastingId}`, { replace: true })
    } catch (e) {
      busy.current = false
      setPhase({ k: 'error', msg: t('Could not save: {reason}', { reason: (e as Error).message }) })
    }
  }

  const onFile = async (f?: Blob) => {
    if (!f) return
    const preview = URL.createObjectURL(f)
    setPhase({ k: 'reading', preview })
    try {
      const { scanLabel } = await import('../lib/scanner')
      const { result, thumbnail } = await scanLabel(f)
      if (!result.isWineLabel) return setPhase({ k: 'error', msg: "That doesn't look like a wine label. Try again with the front label filling the frame.", preview })
      const matches = matchCellar(cellar ?? [], result)
      if (matches.length) setPhase({ k: 'matched', result, thumb: thumbnail, matches, preview })
      else nav('/add/manual', { state: withBarcode(labelToDraft(result, thumbnail)), replace: true })
    } catch (e) {
      setPhase({ k: 'error', msg: (e as Error).name === 'ScanError' ? (e as Error).message : `Something went wrong: ${(e as Error).message}`, preview })
    }
  }

  return (
    <div>
      <PageHeader title={t('Scan label')} back />
      <LiveCamera open={camOpen} onClose={() => setCamOpen(false)} onCapture={onFile} />
      <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => onFile(e.target.files?.[0])} />

      {!canScan && (
        <div className="card mb-5 p-4 text-sm">
          <p className="flex items-center gap-2 font-medium text-cream-50">
            <KeyRound size={16} /> {t('The label reader is not switched on')}
          </p>
          <p className="mt-1 text-cream-400">{t('It runs on your MioVino server with a free AI key. Until then, add the wine by hand.')}</p>
          <Link to="/more#ai" className="mt-3 inline-block text-wine-300 underline">
            {t('How to switch it on')}
          </Link>
        </div>
      )}

      {phase.k === 'idle' && (
        <div className="flex flex-col items-center">
          <div className="relative mt-4 mb-8 flex aspect-[3/4] w-full max-w-xs items-center justify-center rounded-3xl border-2 border-dashed border-ink-600 bg-ink-850">
            <div className="absolute inset-8 rounded-2xl border border-cream-500/30" />
            <div className="text-center text-cream-400">
              <Camera size={40} className="mx-auto mb-3 text-cream-300" />
              <p className="px-6 text-sm">{t('Fill the frame with the front label, in good light.')}</p>
            </div>
          </div>
          <div className="grid w-full max-w-xs gap-2">
            <Button className="py-3.5 text-base" disabled={!canScan} onClick={() => setCamOpen(true)}>
              <Camera size={20} /> {t('Take photo')}
            </Button>
            <Button variant="secondary" disabled={!canScan} onClick={() => fileRef.current?.click()}>
              <ImageUp size={18} /> {t('Choose from library')}
            </Button>
            <Link to="/add/manual" className="mt-2 text-center text-sm text-cream-400 underline">
              {t('Add manually instead')}
            </Link>
          </div>
        </div>
      )}

      {phase.k === 'reading' && (
        <div className="flex flex-col items-center pt-4">
          <img src={phase.preview} alt="" className="mb-6 max-h-80 rounded-2xl object-contain opacity-70" />
          <p className="flex items-center gap-2 text-cream-200">
            <Loader2 className="animate-spin" size={18} /> {t('Reading the label…')}
          </p>
          <p className="mt-1 text-xs text-cream-500">{t('Usually takes a few seconds')}</p>
        </div>
      )}

      {phase.k === 'error' && (
        <div className="flex flex-col items-center pt-4 text-center">
          {phase.preview && <img src={phase.preview} alt="" className="mb-6 max-h-60 rounded-2xl object-contain opacity-60" />}
          <p className="mb-5 text-rose-200">{phase.msg}</p>
          <div className="grid w-full max-w-xs gap-2">
            <Button onClick={() => setCamOpen(true)}>
              <Camera size={18} /> {t('Try again')}
            </Button>
            <Button variant="secondary" onClick={() => nav('/add/manual', { state: withBarcode({}), replace: true })}>
              {t('Add manually')}
            </Button>
          </div>
        </div>
      )}

      {phase.k === 'matched' && (
        <div>
          <p className="mb-1 font-display text-xl text-cream-50">{t('Already in your cellar?')}</p>
          <p className="mb-4 text-sm text-cream-400">
            {t('The label reads')} <span className="text-cream-100">{phase.result.producer} {phase.result.name} {phase.result.vintage ?? 'NV'}</span>.
          </p>
          <div className="space-y-2">
            {phase.matches.map((w) => (
              <div key={w.id} className="card flex items-center gap-3 p-4">
                <Bottle type={w.type} className="h-10 w-4" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-cream-50">
                    {w.producer} · {w.name} {w.vintage ?? 'NV'}
                  </p>
                  <p className="text-xs text-cream-400">{w.inCellar} in cellar</p>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Button
                    className="px-3 py-1.5 text-xs"
                    onClick={async () => {
                      if (barcode) await updateWine(w.id, { barcode })
                      await addBottles(w.id, 1)
                      nav(`/wine/${w.id}`, { replace: true })
                    }}
                  >
                    <Plus size={14} /> {t('Bottle')}
                  </Button>
                  <Button variant="secondary" className="px-3 py-1.5 text-xs" onClick={() => (w.inCellar > 0 ? setAsking(w) : drank(w))}>
                    <WineIcon size={14} /> {t('Just drank it')}
                  </Button>
                </div>
              </div>
            ))}
          </div>
          <Button variant="secondary" className="mt-4 w-full" onClick={() => nav('/add/manual', { state: withBarcode(labelToDraft(phase.result, phase.thumb)), replace: true })}>
            {t('No — it\'s a different wine')}
          </Button>
          <WasItThatBottle
            wine={asking}
            onClose={() => setAsking(undefined)}
            onYes={async () => {
              if (barcode) await updateWine(asking!.id, { barcode })
              nav(`/wine/${asking!.id}/drink`, { replace: true })
            }}
            onNo={() => {
              setAsking(undefined)
              void drank(asking!)
            }}
          />
        </div>
      )}
    </div>
  )
}
