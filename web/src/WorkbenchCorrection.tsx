import { useEffect } from 'react'
import { paperWorkbenchPath } from './examNavigation'

export type ExceptionCorrectionTarget = {
  mode: 'page' | 'submission'
  groupId: string
  batchId?: string
  pageId?: string
  submissionId?: string
  initialReason?: string
}

/** Shared entry for correction actions in answer-sheet and exception lists. */
export function ExceptionCorrectionModal({ target, onClose }: {
  target: ExceptionCorrectionTarget | null
  onClose: () => void
  onSaved: () => Promise<unknown>
}) {
  useEffect(() => {
    if (!target) return
    const returnHash = window.location.hash
    window.location.hash = paperWorkbenchPath({
      groupId: target.groupId,
      submissionId: target.submissionId,
      pageId: target.pageId,
      batchId: target.batchId,
      view: target.mode === 'submission' ? 'admitted' : 'pending',
      returnHash,
    })
    onClose()
  }, [target])
  return null
}
