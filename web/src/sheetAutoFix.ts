import type { ObjectiveGroup, PrintNote, Question, QuestionNumber, Region, Template } from './api'
import { layoutObjectiveGroup, syncObjectiveGroups } from './objectiveLayout'
import { isValidQuestionNumber, nextQuestionNumber, questionAllNumbers, questionNumberStr, questionSortKey } from './questionNumbers'
import {
  SHEET_BODY_BOTTOM,
  allColumnBounds,
  columnBounds,
  isOverlayNote,
  measureHtmlHeightMm,
  resolveSubjectiveRegionConfig,
  splitRichHtmlBlocks,
  subjectiveHeaderHeightMm,
  subjectiveInsetXMm,
  subjectiveRequiredHeightMm,
  subjectiveRichTopPadMm,
  syncSubjectiveQuestionHeights,
  templateFontSizePt,
  templateFontStack,
  trimNoteHtml,
  uniformSubjectiveWidths,
} from './sheetRegions'

const round3 = (n: number) => Math.round(n * 1000) / 1000

const STANDARD_STEPS = [5, 2, 1, 0.5, 0.2, 0.1, 0.05, 0.01]

function bestDivisibleStep(points: number, currentStep = 0.5): number {
  const pointsCents = Math.round((Number(points) || 0) * 100)
  if (pointsCents <= 0) return currentStep
  const curCents = Math.round((Number(currentStep) || 0.5) * 100)
  if (curCents > 0 && pointsCents % curCents === 0) return currentStep
  for (const candidate of STANDARD_STEPS) {
    const c = Math.round(candidate * 100)
    if (c > 0 && pointsCents % c === 0 && candidate <= points) return candidate
  }
  return 0.01
}

type LayoutSlot = { page: number; panel: number; left: number; width: number; top: number; bottom: number; cursorY: number }

type FlowBlock =
  | { kind: 'group'; id: string; page: number; panel: number; y: number; height: number; orderWeight: number }
  | { kind: 'subj'; qid: string; rIndex: number; page: number; panel: number; y: number; height: number; orderWeight: number }
  | { kind: 'note'; id: string; page: number; panel: number; y: number; height: number; orderWeight: number }
  | { kind: 'forbidden'; fIndex: number; page: number; panel: number; y: number; height: number; orderWeight: number }

export function autoResolveTemplateIssues(source: Template): {
  template: Template
  fixedCount: number
  remainingOverflow: number
  summary: string[]
} {
  if (source.external_sheet) {
    return { template: source, fixedCount: 0, remainingOverflow: 0, summary: [] }
  }

  let working = structuredClone(source)
  const summary: string[] = []
  let fixedCount = 0

  // 1. Ensure objective groups exist & drop empty objective groups
  working = syncObjectiveGroups(working)
  const usedGroupIds = new Set(working.questions.filter(q => q.type !== 'subjective').map(q => q.choice_group).filter(Boolean))
  const beforeGroupLen = (working.objective_groups || []).length
  const nonEmptyGroups = (working.objective_groups || []).filter(g => usedGroupIds.has(g.id))
  if (nonEmptyGroups.length < beforeGroupLen) {
    const removed = beforeGroupLen - nonEmptyGroups.length
    fixedCount += removed
    summary.push(`清理 ${removed} 个空选择题组`)
    working = { ...working, objective_groups: nonEmptyGroups }
  }

  // 2. Fix duplicate question numbers & invalid scoring steps / non-positive points
  const seenNumbers = new Set<string>()
  let maxNumber = nextQuestionNumber(working.questions.flatMap(questionAllNumbers)) - 1
  let dupFixed = 0
  let stepFixed = 0
  working.questions = working.questions.map(q => {
    let next = { ...q }
    if (!next.parts?.length && !next.group_items?.length) {
      if (!isValidQuestionNumber(next.number) || seenNumbers.has(questionNumberStr(next.number))) {
        maxNumber += 1
        next.number = maxNumber
        dupFixed++
      }
      seenNumbers.add(questionNumberStr(next.number))
    } else if (next.group_items?.length) {
      next.group_items = next.group_items.map(item => {
        if (!isValidQuestionNumber(item.number) || seenNumbers.has(questionNumberStr(item.number))) {
          maxNumber += 1
          dupFixed++
          seenNumbers.add(String(maxNumber))
          return { ...item, number: maxNumber }
        }
        seenNumbers.add(questionNumberStr(item.number))
        return item
      })
      next.number = next.group_items[0]?.number ?? next.number
      next.points = Math.round(next.group_items.reduce((sum, item) => sum + Math.round(Number(item.points || 0) * 100), 0)) / 100
    } else if (next.parts?.length) {
      next.parts = next.parts.map(part => {
        if (!isValidQuestionNumber(part.number) || seenNumbers.has(questionNumberStr(part.number))) {
          maxNumber += 1
          dupFixed++
          seenNumbers.add(String(maxNumber))
          return { ...part, number: maxNumber }
        }
        seenNumbers.add(questionNumberStr(part.number))
        return part
      })
      next.number = next.parts[0]?.number ?? next.number
      next.points = Math.round(next.parts.reduce((sum, p) => sum + Math.round(Number(p.points || 0) * 100), 0)) / 100
    }
    if (next.type === 'subjective' && !working.statistics_mode && !next.parts?.length) {
      if (!(Number(next.points) > 0)) {
        next.points = 10
        stepFixed++
      }
      const nextStep = bestDivisibleStep(next.points, next.step ?? 0.5)
      if (Math.abs(nextStep - (next.step ?? 0.5)) > 1e-6) {
        next.step = nextStep
        stepFixed++
      }
    }
    return next
  })
  if (dupFixed > 0) {
    fixedCount += dupFixed
    summary.push(`顺延重排 ${dupFixed} 个重复题号`)
  }
  if (stepFixed > 0) {
    fixedCount += stepFixed
    summary.push(`调整 ${stepFixed} 题分值/步长`)
  }

  // 3. Trim print_notes trailing blanks, re-sync subjective heights & uniform widths
  if (working.print_notes?.length) {
    let trimmedCount = 0
    working = {
      ...working,
      print_notes: working.print_notes.map(n => {
        const cleaned = trimNoteHtml(n.html)
        const nextOverlay = isOverlayNote(n)
        if (cleaned !== n.html || n.overlay !== nextOverlay) trimmedCount++
        return { ...n, html: cleaned, overlay: nextOverlay }
      }),
    }
    if (trimmedCount > 0) {
      fixedCount += trimmedCount
      summary.push(`优化 ${trimmedCount} 处版面文字叠加态与空白区域`)
    }
  }
  let trimmedSubjCount = 0
  working.questions = working.questions.map(q => {
    if (q.type !== 'subjective') return q
    let changed = false
    let next = { ...q }
    if (typeof next.content_html === 'string') {
      const cleaned = trimNoteHtml(next.content_html)
      if (cleaned !== next.content_html) {
        next.content_html = cleaned
        changed = true
        trimmedSubjCount++
      }
    }
    if (next.parts?.length) {
      next.parts = next.parts.map(p => {
        if (typeof p.content_html !== 'string') return p
        const cleaned = trimNoteHtml(p.content_html)
        if (cleaned !== p.content_html) {
          changed = true
          trimmedSubjCount++
          return { ...p, content_html: cleaned }
        }
        return p
      })
    }
    if (next.print_parts?.length) {
      next.print_parts = next.print_parts.map(p => {
        if (typeof p.content_html !== 'string') return p
        const cleaned = trimNoteHtml(p.content_html)
        if (cleaned !== p.content_html) {
          changed = true
          trimmedSubjCount++
          return { ...p, content_html: cleaned }
        }
        return p
      })
    }
    return changed ? next : q
  })
  if (trimmedSubjCount > 0) {
    fixedCount += trimmedSubjCount
    summary.push(`清理 ${trimmedSubjCount} 处主观题末尾空白段落`)
  }
  // Merge prior auto_split segments before re-measuring & re-splitting
  const autoSplitEnabled = working.auto_split_across_pages !== false
  if (autoSplitEnabled) {
    working.questions = working.questions.map(q => {
      if (q.type !== 'subjective' || q.parts?.length || q.print_parts?.length || q.regions.length <= 1) return q
      if (!q.regions.every(r => r.auto_split)) return q
      const first = { ...q.regions[0] }
      const hasSplitContent = q.regions.some(r => r.split_content)
      let fullHtml = q.content_html
      if (hasSplitContent) {
        const joined = q.regions.map(r => r.content_html || '').filter(Boolean).join('')
        if (joined && !trimNoteHtml(fullHtml || '')) fullHtml = joined
        delete first.content_html
        delete first.split_content
        if (first.lines === 0 && q.lines !== undefined) first.lines = q.lines
      }
      delete first.auto_split
      delete first.total_height
      const totalH = first.total_height || q.regions.reduce((s, r) => s + r.height, 0)
      return {
        ...q,
        ...(fullHtml !== undefined ? { content_html: fullHtml } : {}),
        regions: [{ ...first, height: round3(totalH), min_height: round3(totalH) }],
      }
    })
  }
  const beforeHeights = working.questions.map(q => q.regions.map(r => r.height))
  working = syncObjectiveGroups(working)
  working = uniformSubjectiveWidths(working)
  working = syncSubjectiveQuestionHeights(working)
  // Place any subjective questions without regions so reflow places them cleanly
  working.questions = working.questions.map(q => {
    if (q.type !== 'subjective' || q.regions.length) return q
    const bounds = columnBounds(working, 1, 12, 0)
    const req = round3(Math.max(12, subjectiveRequiredHeightMm(working, q, bounds.width)))
    fixedCount += 1
    return {
      ...q,
      regions: [{
        page: 1,
        x: bounds.left,
        y: bounds.top,
        width: bounds.width,
        height: req,
        min_height: req,
        anchor_page: 1,
        anchor_x: bounds.left,
        anchor_y: bounds.top,
      }],
    }
  })

  let resizedCount = 0
  working.questions.forEach((q, qi) => {
    if (q.type !== 'subjective') return
    q.regions.forEach((r, ri) => {
      const prevH = beforeHeights[qi]?.[ri]
      if (prevH !== undefined && Math.abs(r.height - prevH) > 0.25) resizedCount++
    })
  })
  if (resizedCount > 0) {
    fixedCount += resizedCount
    summary.push(`自适应调整 ${resizedCount} 处题区高度`)
  }

  // 4. Sequential column-by-column reflow eliminating overlap & out-of-bounds
  const sides = Math.max(1, working.sides || 1)
  const slots: LayoutSlot[] = []
  for (let page = 1; page <= sides; page++) {
    for (const col of allColumnBounds(working, page)) {
      slots.push({
        page,
        panel: col.panel,
        left: col.left,
        width: col.width,
        top: col.top,
        bottom: SHEET_BODY_BOTTOM,
        cursorY: col.top,
      })
    }
  }

  const slotIndexFor = (page: number, x: number) => {
    const p = Math.max(1, Math.min(sides, Math.round(page || 1)))
    const col = columnBounds(working, p, x)
    const idx = slots.findIndex(s => s.page === p && s.panel === col.panel)
    return idx >= 0 ? idx : 0
  }

  const blocks: FlowBlock[] = []
  ;(working.objective_groups || []).forEach((grp, idx) => {
    const members = working.questions.filter(q => q.type !== 'subjective' && q.choice_group === grp.id)
    const firstKey = members.length ? Math.min(...members.map(q => questionSortKey(q.number)[0] || 0)) : 10000 + idx
    const col = columnBounds(working, Math.max(1, Math.min(sides, grp.page || 1)), grp.x)
    blocks.push({
      kind: 'group',
      id: grp.id,
      page: Math.max(1, Math.min(sides, grp.page || 1)),
      panel: col.panel,
      y: grp.y,
      height: grp.height,
      orderWeight: firstKey,
    })
  })

  working.questions.forEach(q => {
    if (q.type !== 'subjective') return
    q.regions.forEach((r, rIndex) => {
      const p = Math.max(1, Math.min(sides, r.page || 1))
      const col = columnBounds(working, p, r.x)
      const sk = questionSortKey(q.number)
      const weight = ((sk[0] || 0) * 1000 + (sk[1] || 0)) * 100 + rIndex
      blocks.push({
        kind: 'subj',
        qid: q.id,
        rIndex,
        page: p,
        panel: col.panel,
        y: r.y,
        height: r.height,
        orderWeight: weight,
      })
    })
  })

  ;(working.print_notes || []).forEach((n, idx) => {
    if (isOverlayNote(n)) return
    const p = Math.max(1, Math.min(sides, n.page || 1))
    const col = columnBounds(working, p, n.x)
    blocks.push({
      kind: 'note',
      id: n.id,
      page: p,
      panel: col.panel,
      y: n.y,
      height: n.height,
      orderWeight: 50000 + idx,
    })
  })

  ;(working.forbidden_regions || []).forEach((f, fIndex) => {
    const p = Math.max(1, Math.min(sides, f.page || 1))
    const col = columnBounds(working, p, f.x)
    blocks.push({
      kind: 'forbidden',
      fIndex,
      page: p,
      panel: col.panel,
      y: f.y,
      height: f.height,
      orderWeight: 60000 + fIndex,
    })
  })

  blocks.sort((a, b) => a.page - b.page || a.panel - b.panel || a.y - b.y || a.orderWeight - b.orderWeight)

  let movedBlocks = 0
  let remainingOverflow = 0
  const groupPlacements = new Map<string, { page: number; panel: number; x: number; y: number }>()
  const subjPlacements = new Map<string, Map<number, { page: number; x: number; y: number }>>()
  const subjSplitPlacements = new Map<string, Region[]>()
  const notePlacements = new Map<string, { page: number; x: number; y: number }>()
  const forbiddenPlacements = new Map<number, { page: number; x: number; y: number }>()
  const qById = new Map(working.questions.map(q => [q.id, q]))

  let activeSlot = 0
  for (const blk of blocks) {
    const origSlot = slotIndexFor(blk.page, columnBounds(working, blk.page, 12, blk.panel).left)
    const startIdx = Math.max(activeSlot, origSlot)
    const blkQ = blk.kind === 'subj' ? qById.get(blk.qid) : undefined
    const trySplitFirst = blk.kind === 'subj' && autoSplitEnabled && !!blkQ && !blkQ.parts?.length && !blkQ.print_parts?.length && blkQ.regions.length === 1
    let chosenSlotIdx = -1
    let chosenY = 0
    const maxWholeSearch = trySplitFirst ? startIdx + 1 : slots.length
    for (let idx = startIdx; idx < maxWholeSearch; idx++) {
      const slot = slots[idx]
      const candidateY = round3(Math.max(slot.top, slot.cursorY, idx === origSlot ? blk.y : slot.top))
      if (candidateY + blk.height <= slot.bottom + 0.001) {
        chosenSlotIdx = idx
        chosenY = candidateY
        break
      }
    }

    // Try cross-column / cross-page splitting for subjective blocks when enabled
    if (chosenSlotIdx < 0 && blk.kind === 'subj' && autoSplitEnabled) {
      const q = qById.get(blk.qid)
      const origRegion = q?.regions[blk.rIndex]
      if (q && origRegion && !q.parts?.length && !q.print_parts?.length && q.regions.length === 1) {
        const hasBg0 = !!working.background_assets?.[String(origRegion.page)]
        const cfg0 = resolveSubjectiveRegionConfig(q, origRegion, 0, hasBg0)
        const htmlBlocks = splitRichHtmlBlocks(cfg0.content_html || '')
        const fontSize = templateFontSizePt(working, 'subjective')
        const leading = working.leading ?? Math.max(fontSize, 18)
        const insetX = subjectiveInsetXMm(working)
        const fontCss = templateFontStack(working, 'subjective')
        const label = String(cfg0.print_label || cfg0.number || '')
        const { headerTopMm, extraHeightMm } = subjectiveHeaderHeightMm(cfg0.show_number !== false, label, cfg0.note, slots[0].width)
        const hasImg = !!cfg0.image_asset_id
        const customBox = hasImg && cfg0.image_box && typeof cfg0.image_box.y === 'number' && typeof cfg0.image_box.height === 'number' ? cfg0.image_box : null
        const imgH = hasImg && !customBox ? Math.max(0, cfg0.image_height ?? 25) : 0
        const isFill = (cfg0.style || 'line') === 'line' && !!cfg0.line_fill

        if (htmlBlocks.length >= 2) {
          const measureSlice = (slice: string[], slotW: number) => {
            const cand = slice.join('')
            const textH = measureHtmlHeightMm(cand, Math.max(6, slotW - 2 * insetX), fontSize, leading, true, fontCss)
            const topP = subjectiveRichTopPadMm(cand, fontSize, leading)
            return textH + topP
          }
          const trailingH = Math.max(
            0,
            subjectiveRequiredHeightMm(working, { ...cfg0, content_html: '', show_number: false, note: '', image_asset_id: undefined, image_height: 0, image_box: undefined }, slots[0].width, cfg0.lines) -
              subjectiveRequiredHeightMm(working, { ...cfg0, style: 'none', content_html: '', show_number: false, note: '', image_asset_id: undefined, image_height: 0, image_box: undefined }, slots[0].width, cfg0.lines),
          )
          const minFirstH = Math.max(18, subjectiveRequiredHeightMm(working, { ...cfg0, content_html: htmlBlocks[0], ...(isFill ? {} : { style: 'none' }) }, slots[0].width))
          let pos = 0
          let sIdx = startIdx
          let placedH = 0
          const segs: { slotIdx: number; y: number; h: number; html: string; isLast: boolean }[] = []
          while (pos < htmlBlocks.length && sIdx < slots.length) {
            const slot = slots[sIdx]
            const candY = round3(Math.max(slot.top, slot.cursorY, sIdx === origSlot ? blk.y : slot.top))
            const avail = round3(slot.bottom - candY)
            const needMin = segs.length === 0 ? minFirstH : 14
            if (avail + 0.001 < needMin) {
              sIdx++
              continue
            }
            let overhead = segs.length === 0 ? headerTopMm + 2.5 + extraHeightMm + imgH : 4.5
            if (segs.length === 0 && customBox) overhead = Math.max(overhead, customBox.y + customBox.height + 1.5)
            const budget = Math.max(0, avail - overhead)
            const rem = htmlBlocks.slice(pos)
            let lo = 1
            let hi = rem.length
            let bestK = 0
            while (lo <= hi) {
              const mid = Math.floor((lo + hi) / 2)
              if (measureSlice(rem.slice(0, mid), slot.width) <= budget + 0.001) {
                bestK = mid
                lo = mid + 1
              } else {
                hi = mid - 1
              }
            }
            if (bestK === 0) {
              if (sIdx < slots.length - 1) {
                sIdx++
                continue
              }
              bestK = rem.length
            }
            const segSlice = rem.slice(0, bestK)
            const segHtml = segSlice.join('')
            const segTextH = measureSlice(segSlice, slot.width)
            pos += bestK
            if (pos < htmlBlocks.length) {
              segs.push({ slotIdx: sIdx, y: candY, h: avail, html: segHtml, isLast: false })
              placedH += avail
              sIdx++
            } else {
              const minLastH = Math.ceil((overhead + segTextH + trailingH) * 1000) / 1000
              const desiredLast = Math.max(minLastH, round3(blk.height - placedH))
              if (desiredLast <= avail + 0.001) {
                segs.push({ slotIdx: sIdx, y: candY, h: round3(desiredLast), html: segHtml, isLast: true })
                placedH += round3(desiredLast)
              } else if (sIdx < slots.length - 1) {
                segs.push({ slotIdx: sIdx, y: candY, h: avail, html: segHtml, isLast: false })
                placedH += avail
                let remAns = round3(Math.max(12, desiredLast - avail))
                sIdx++
                while (remAns > 0.001 && sIdx < slots.length) {
                  const ns = slots[sIdx]
                  const ny = round3(Math.max(ns.top, ns.cursorY))
                  const navail = round3(ns.bottom - ny)
                  if (navail + 0.001 < Math.min(12, remAns)) {
                    sIdx++
                    continue
                  }
                  const nh = round3(Math.min(remAns, sIdx === slots.length - 1 ? Math.max(remAns, navail) : navail))
                  segs.push({ slotIdx: sIdx, y: ny, h: nh, html: '', isLast: round3(remAns - nh) <= 0.001 })
                  remAns = round3(remAns - nh)
                  sIdx++
                }
              } else {
                segs.push({ slotIdx: sIdx, y: candY, h: round3(desiredLast), html: segHtml, isLast: true })
              }
              break
            }
          }
          if (segs.length > 1) {
            const totalH = round3(segs.reduce((s, g) => s + g.h, 0))
            const builtRegions: Region[] = segs.map((g, segIdx) => {
              const slot = slots[g.slotIdx]
              slot.cursorY = round3(g.y + g.h + 1.0)
              activeSlot = Math.max(activeSlot, g.slotIdx)
              return {
                ...(segIdx === 0 ? origRegion : {}),
                page: slot.page,
                x: slot.left,
                y: g.y,
                width: slot.width,
                height: g.h,
                min_height: g.h,
                anchor_page: segIdx === 0 ? origRegion.anchor_page ?? slot.page : slot.page,
                anchor_x: segIdx === 0 ? origRegion.anchor_x ?? slot.left : slot.left,
                anchor_y: segIdx === 0 ? origRegion.anchor_y ?? g.y : g.y,
                auto_split: true,
                split_content: true,
                total_height: totalH,
                content_html: g.html,
                ...(!g.isLast && !isFill ? { lines: 0 } : {}),
              }
            })
            subjSplitPlacements.set(blk.qid, builtRegions)
            movedBlocks++
            continue
          }
        } else {
          const minFirstLineH = Math.max(18, Math.min(28, subjectiveRequiredHeightMm(working, { ...cfg0, lines: 1, line_fill: true }, slots[0].width)))
          let remH = round3(blk.height)
          let sIdx = startIdx
          const segs: { slotIdx: number; y: number; h: number }[] = []
          while (remH > 0.001 && sIdx < slots.length) {
            const slot = slots[sIdx]
            const candY = round3(Math.max(slot.top, slot.cursorY, sIdx === origSlot ? blk.y : slot.top))
            const avail = round3(slot.bottom - candY)
            const needMin = segs.length === 0 ? Math.min(remH, minFirstLineH) : Math.min(12, remH)
            if (avail + 0.001 < needMin) {
              sIdx++
              continue
            }
            let segH = round3(Math.min(remH, sIdx === slots.length - 1 ? Math.max(remH, avail) : avail))
            if (remH - segH > 0.001 && remH - segH < 12 && segH - (12 - (remH - segH)) >= needMin) {
              segH = round3(remH - 12)
            }
            segs.push({ slotIdx: sIdx, y: candY, h: segH })
            remH = round3(remH - segH)
            sIdx++
          }
          if (segs.length > 1 && remH <= 0.001) {
            const totalH = round3(segs.reduce((s, g) => s + g.h, 0))
            const builtRegions: Region[] = segs.map((g, segIdx) => {
              const slot = slots[g.slotIdx]
              slot.cursorY = round3(g.y + g.h + 1.0)
              activeSlot = Math.max(activeSlot, g.slotIdx)
              return {
                ...(segIdx === 0 ? origRegion : {}),
                page: slot.page,
                x: slot.left,
                y: g.y,
                width: slot.width,
                height: g.h,
                min_height: g.h,
                anchor_page: segIdx === 0 ? origRegion.anchor_page ?? slot.page : slot.page,
                anchor_x: segIdx === 0 ? origRegion.anchor_x ?? slot.left : slot.left,
                anchor_y: segIdx === 0 ? origRegion.anchor_y ?? g.y : g.y,
                auto_split: true,
                total_height: totalH,
              }
            })
            subjSplitPlacements.set(blk.qid, builtRegions)
            movedBlocks++
            continue
          }
        }
      }
    }

    if (chosenSlotIdx < 0) {
      // Retry from earliest slot with room if later slot had tighter start
      for (let idx = activeSlot; idx < slots.length; idx++) {
        const slot = slots[idx]
        const candidateY = round3(Math.max(slot.top, slot.cursorY))
        if (candidateY + blk.height <= slot.bottom + 0.001) {
          chosenSlotIdx = idx
          chosenY = candidateY
          break
        }
      }
    }
    if (chosenSlotIdx < 0) {
      chosenSlotIdx = slots.length - 1
      const last = slots[chosenSlotIdx]
      chosenY = round3(Math.max(last.top, Math.min(last.bottom - Math.min(blk.height, 12), last.cursorY)))
      remainingOverflow++
    }
    const target = slots[chosenSlotIdx]
    activeSlot = chosenSlotIdx
    target.cursorY = round3(chosenY + blk.height + 1.0)
    if (target.page !== blk.page || target.panel !== blk.panel || Math.abs(chosenY - blk.y) > 0.2) {
      movedBlocks++
    }
    if (blk.kind === 'group') {
      groupPlacements.set(blk.id, { page: target.page, panel: target.panel, x: target.left, y: chosenY })
    } else if (blk.kind === 'subj') {
      const m = subjPlacements.get(blk.qid) || new Map()
      m.set(blk.rIndex, { page: target.page, x: target.left, y: chosenY })
      subjPlacements.set(blk.qid, m)
    } else if (blk.kind === 'note') {
      notePlacements.set(blk.id, { page: target.page, x: target.left, y: chosenY })
    } else if (blk.kind === 'forbidden') {
      forbiddenPlacements.set(blk.fIndex, { page: target.page, x: target.left, y: chosenY })
    }
  }

  if (movedBlocks > 0) {
    fixedCount += movedBlocks
    summary.push(`重排消除 ${movedBlocks} 处重叠或越界`)
  }

  // Apply placements cleanly
  let nextQuestions = working.questions.map(q => {
    if (q.type !== 'subjective') return q
    const splitPlaced = subjSplitPlacements.get(q.id)
    if (splitPlaced) return { ...q, regions: splitPlaced }
    const placed = subjPlacements.get(q.id)
    if (!placed) return q
    return {
      ...q,
      regions: q.regions.map((r, idx) => {
        const p = placed.get(idx)
        if (!p) return r
        return {
          ...r,
          page: p.page,
          x: p.x,
          y: p.y,
          anchor_page: p.page,
          anchor_x: p.x,
          anchor_y: p.y,
          min_height: r.height,
        }
      }),
    }
  })

  const nextGroups: ObjectiveGroup[] = []
  const updatedMemberMap = new Map<string, Question>()
  for (const grp of working.objective_groups || []) {
    const p = groupPlacements.get(grp.id)
    const movedGrp: ObjectiveGroup = p ? { ...grp, page: p.page, panel: p.panel, x: p.x, y: p.y, locked_regions: undefined } : grp
    const members = nextQuestions.filter(q => q.type !== 'subjective' && q.choice_group === grp.id)
    const laidOut = layoutObjectiveGroup(working, movedGrp, members)
    nextGroups.push(laidOut.group)
    laidOut.questions.forEach(q => updatedMemberMap.set(q.id, q))
  }
  nextQuestions = nextQuestions.map(q => updatedMemberMap.get(q.id) ?? q)

  const nextNotes: PrintNote[] | undefined = working.print_notes?.map(n => {
    const p = notePlacements.get(n.id)
    return p ? { ...n, page: p.page, x: p.x, y: p.y } : n
  })

  const nextForbidden: Region[] | undefined = working.forbidden_regions?.map((f, idx) => {
    const p = forbiddenPlacements.get(idx)
    return p ? { ...f, page: p.page, x: p.x, y: p.y } : f
  })

  working = {
    ...working,
    questions: nextQuestions,
    objective_groups: nextGroups,
    ...(nextNotes ? { print_notes: nextNotes } : {}),
    ...(nextForbidden ? { forbidden_regions: nextForbidden } : {}),
  }

  return { template: working, fixedCount, remainingOverflow, summary }
}
