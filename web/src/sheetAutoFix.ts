import type { ObjectiveGroup, PrintNote, Question, QuestionNumber, Region, Template } from './api'
import { layoutObjectiveGroup, syncObjectiveGroups } from './objectiveLayout'
import { isValidQuestionNumber, nextQuestionNumber, questionAllNumbers, questionNumberStr, questionSortKey } from './questionNumbers'
import {
  SHEET_BODY_BOTTOM,
  allColumnBounds,
  columnBounds,
  isOverlayNote,
  subjectiveRequiredHeightMm,
  syncSubjectiveQuestionHeights,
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
  const notePlacements = new Map<string, { page: number; x: number; y: number }>()
  const forbiddenPlacements = new Map<number, { page: number; x: number; y: number }>()

  let activeSlot = 0
  for (const blk of blocks) {
    const origSlot = slotIndexFor(blk.page, columnBounds(working, blk.page, 12, blk.panel).left)
    const startIdx = Math.max(activeSlot, origSlot)
    let chosenSlotIdx = -1
    let chosenY = 0
    for (let idx = startIdx; idx < slots.length; idx++) {
      const slot = slots[idx]
      const candidateY = round3(Math.max(slot.top, slot.cursorY, idx === origSlot ? blk.y : slot.top))
      if (candidateY + blk.height <= slot.bottom + 0.001) {
        chosenSlotIdx = idx
        chosenY = candidateY
        break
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
