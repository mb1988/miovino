import { t } from '../lib/i18n'
import type { WineWithBottles } from '../lib/types'
import { Button, Sheet } from './ui'

/** "Just drank it" on a wine that has bottles in the cellar: was it one of those, or another one? */
export function WasItThatBottle({ wine, onYes, onNo, onClose }: { wine?: WineWithBottles; onYes: () => void; onNo: () => void; onClose: () => void }) {
  return (
    <Sheet open={!!wine} onClose={onClose} title={t('Was it the bottle in your cellar?')}>
      {wine && (
        <>
          <p className="font-display text-xl text-cream-50">{t('Was it the bottle in your cellar?')}</p>
          <p className="mt-1 mb-4 text-sm text-cream-400">
            {wine.producer} · {wine.name} {wine.vintage ?? 'NV'}
          </p>
          <div className="grid gap-2">
            <Button className="py-3" onClick={onYes}>
              {t('Yes, that one')}
            </Button>
            <Button variant="secondary" className="py-3" onClick={onNo}>
              {t('No, another bottle')}
            </Button>
          </div>
        </>
      )}
    </Sheet>
  )
}
