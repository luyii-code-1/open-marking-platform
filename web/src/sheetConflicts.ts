import type { Region, Template } from './api'
import { choiceWidth, formatQuestionRanges } from './objectiveLayout'
import {
  SHEET_BODY_BOTTOM,
  columnBounds,
  intersectionRect,
  isOverlayNote,
  measureHtmlHeightMm,
  resolveSubjectiveRegionConfig,
  subjectiveRequiredHeightMm,
  templateFontSizePt,
  templateFontStack,
} from './sheetRegions'

export type ConflictTargetRef = {
  kind: 'objective_group' | 'question' | 'print_note' | 'forbidden_region'
  id: string
  index?: number
  page?: number
}

export type TemplateConflict = {
  id: string
  kind: 'overlap' | 'out_of_bounds' | 'overflow' | 'duplicate_number' | 'config'
  severity: 'error' | 'warning'
  page?: number
  rect?: Region
  targets: ConflictTargetRef[]
  message: string
}

export type TemplateConflictSummary = {
  conflicts: TemplateConflict[]
  hasBlockingForPublish: boolean
  targetMessages: Map<string, string[]>
  byPage: (page: number) => TemplateConflict[]
}

const targetKey = (kind: ConflictTargetRef['kind'], id: string, index?: number) =>
  index !== undefined && kind === 'question' ? `${kind}:${id}:${index}` : `${kind}:${id}`

export function analyzeTemplateConflicts(template: Template): TemplateConflictSummary {
  if (template.external_sheet) {
    return {
      conflicts: [],
      hasBlockingForPublish: false,
      targetMessages: new Map(),
      byPage: () => [],
    }
  }

  const conflicts: TemplateConflict[] = []
  const targetMessages = new Map<string, string[]>()

  const markTarget = (ref: ConflictTargetRef, msg: string) => {
    const baseKey = `${ref.kind}:${ref.id}`
    targetMessages.set(baseKey, [...(targetMessages.get(baseKey) || []), msg])
    if (ref.index !== undefined) {
      const idxKey = targetKey(ref.kind, ref.id, ref.index)
      if (idxKey !== baseKey) {
        targetMessages.set(idxKey, [...(targetMessages.get(idxKey) || []), msg])
      }
    }
  }

  const addConflict = (conflict: TemplateConflict) => {
    conflicts.push(conflict)
    for (const ref of conflict.targets) markTarget(ref, conflict.message)
  }

  type BoxEntry = {
    label: string
    rect: Region
    ref: ConflictTargetRef
  }
  const boxes: BoxEntry[] = []

  for (const grp of template.objective_groups || []) {
    const members = template.questions.filter(q => q.type !== 'subjective' && q.choice_group === grp.id)
    const range = formatQuestionRanges(members.map(q => q.number))
    const label = range ? `选择题组 ${range}` : '空选择题组'
    const ref: ConflictTargetRef = { kind: 'objective_group', id: grp.id, page: grp.page }
    const rect: Region = { page: grp.page, x: grp.x, y: grp.y, width: grp.width, height: grp.height }
    boxes.push({ label, rect, ref })

    if (!members.length) {
      addConflict({
        id: `empty-grp-${grp.id}`,
        kind: 'config',
        severity: 'warning',
        page: grp.page,
        rect,
        targets: [ref],
        message: '空选择题组：请在左侧添加选择题或删除空题组',
      })
    } else if (members.some(q => choiceWidth(q.options) > grp.width - 3 + 0.01)) {
      addConflict({
        id: `narrow-grp-${grp.id}`,
        kind: 'overflow',
        severity: 'error',
        page: grp.page,
        rect,
        targets: [ref],
        message: `${label} 选项过多超出当前栏宽，请调整纸张或分栏`,
      })
    }
  }

  const groupIds = new Set((template.objective_groups || []).map(g => g.id))
  for (const q of template.questions) {
    if (q.type !== 'subjective') {
      if (!q.choice_group || !groupIds.has(q.choice_group)) {
        for (let i = 0; i < q.regions.length; i++) {
          const r = q.regions[i]
          boxes.push({ label: `第${q.number}题`, rect: r, ref: { kind: 'question', id: q.id, index: i, page: r.page } })
        }
      }
      continue
    }
    if (!q.regions.length) {
      addConflict({
        id: `unplaced-${q.id}`,
        kind: 'config',
        severity: 'error',
        targets: [{ kind: 'question', id: q.id }],
        message: `第${q.number}题尚未设置答题区域`,
      })
    }
    const isAutoSplitQ = q.regions.length > 1 && q.regions.some((r, idx) => idx > 0 && r.auto_split)
    for (let i = 0; i < q.regions.length; i++) {
      const r = q.regions[i]
      const label = q.print_label || `第${r.part_number ?? q.number}题`
      const ref: ConflictTargetRef = { kind: 'question', id: q.id, index: i, page: r.page }
      boxes.push({ label, rect: r, ref })
      if (!q.parts && !q.print_parts && !isAutoSplitQ) {
        const hasBg = !!template.background_assets?.[String(r.page)]
        const resolved = resolveSubjectiveRegionConfig(q, r, i, hasBg)
        const needed = subjectiveRequiredHeightMm(template, resolved, r.width, resolved.lines, true)
        if (needed > r.height + 1.0) {
          addConflict({
            id: `subj-overflow-${q.id}-${i}`,
            kind: 'overflow',
            severity: 'error',
            page: r.page,
            rect: r,
            targets: [ref],
            message: `${label} 内容或横线超出框高（需 ${Math.ceil(needed)}mm / 当前 ${Math.floor(r.height)}mm）`,
          })
        }
      }
    }
    if (isAutoSplitQ && !q.parts && !q.print_parts && q.regions.length > 0) {
      const hasSplitContent = q.regions.some(reg => reg.split_content)
      if (hasSplitContent) {
        q.regions.forEach((reg, idx) => {
          const segLabel = q.print_label || `第${reg.part_number ?? q.number}题`
          const hasBg = !!template.background_assets?.[String(reg.page)]
          const resolvedSeg = resolveSubjectiveRegionConfig(q, reg, idx, hasBg)
          const neededSeg = subjectiveRequiredHeightMm(template, resolvedSeg, reg.width, resolvedSeg.lines, true)
          if (neededSeg > reg.height + 1.0) {
            addConflict({
              id: `subj-overflow-${q.id}-${idx}`,
              kind: 'overflow',
              severity: 'error',
              page: reg.page,
              rect: reg,
              targets: [{ kind: 'question', id: q.id, index: idx, page: reg.page }],
              message: `${segLabel} 分段内容超出当前框高（需 ${Math.ceil(neededSeg)}mm / 当前 ${Math.floor(reg.height)}mm）`,
            })
          }
        })
      }
      const first = q.regions[0]
      const label = q.print_label || `第${first.part_number ?? q.number}题`
      const hasBg0 = !!template.background_assets?.[String(first.page)]
      const totalCheckPrompt = hasSplitContent
        ? q
        : resolveSubjectiveRegionConfig(q, first, 0, hasBg0)
      const needed = subjectiveRequiredHeightMm(template, totalCheckPrompt, first.width, totalCheckPrompt.lines, true)
      const totalH = q.regions.reduce((sum, reg) => sum + (reg.height || 0), 0)
      if (needed > totalH + 1.0) {
        addConflict({
          id: `subj-overflow-${q.id}-0`,
          kind: 'overflow',
          severity: 'error',
          page: first.page,
          rect: first,
          targets: [{ kind: 'question', id: q.id, index: 0, page: first.page }],
          message: `${label} 跨段总高不足以容纳内容或横线（需 ${Math.ceil(needed)}mm / 当前合计 ${Math.floor(totalH)}mm）`,
        })
      }
    }
  }

  const pageWidth = template.paper === 'A3' ? 420 : 210
  for (const note of template.print_notes || []) {
    const ref: ConflictTargetRef = { kind: 'print_note', id: note.id, page: note.page }
    const rect: Region = { page: note.page, x: note.x, y: note.y, width: note.width, height: note.height }
    if (isOverlayNote(note)) {
      if (note.page < 1 || note.page > template.sides) {
        addConflict({
          id: `page-oob-print_note-${note.id}`,
          kind: 'out_of_bounds',
          severity: 'error',
          page: note.page,
          rect,
          targets: [ref],
          message: '版面文字（叠加态）所在页码超出当前题卡面数',
        })
      } else if (note.x < -0.05 || note.x + note.width > pageWidth + 0.05 || note.y < -0.05 || note.y + note.height > 297 + 0.05) {
        addConflict({
          id: `page-edge-oob-print_note-${note.id}`,
          kind: 'out_of_bounds',
          severity: 'error',
          page: note.page,
          rect,
          targets: [ref],
          message: '版面文字（叠加态）超出纸张范围',
        })
      }
    } else {
      boxes.push({ label: '版面文字', rect, ref })
    }
    const needed = measureHtmlHeightMm(note.html, note.width, templateFontSizePt(template, 'note'), template.leading ?? 13, true, templateFontStack(template, 'note'))
    if (needed > note.height + 0.8) {
      addConflict({
        id: `note-overflow-${note.id}`,
        kind: 'overflow',
        severity: 'error',
        page: note.page,
        rect,
        targets: [ref],
        message: '版面文字高度不足以容纳全部内容',
      })
    }
  }

  (template.forbidden_regions || []).forEach((r, index) => {
    const ref: ConflictTargetRef = { kind: 'forbidden_region', id: String(index), index, page: r.page }
    boxes.push({ label: `禁答区 ${index + 1}`, rect: r, ref })
  })

  // Bounds check for every box
  for (const entry of boxes) {
    const { rect, label, ref } = entry
    if (rect.page < 1 || rect.page > template.sides) {
      addConflict({
        id: `page-oob-${ref.kind}-${ref.id}-${ref.index ?? 0}`,
        kind: 'out_of_bounds',
        severity: 'error',
        page: rect.page,
        rect,
        targets: [ref],
        message: `${label} 所在页码超出当前题卡面数`,
      })
      continue
    }
    const bounds = columnBounds(template, rect.page, rect.x)
    if (rect.y < bounds.top - 0.05) {
      const strip: Region = {
        page: rect.page,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: Math.min(rect.height, bounds.top - rect.y),
      }
      addConflict({
        id: `top-oob-${ref.kind}-${ref.id}-${ref.index ?? 0}`,
        kind: 'out_of_bounds',
        severity: 'error',
        page: rect.page,
        rect: strip,
        targets: [ref],
        message: `${label} 侵入页首区（需从 ${bounds.top}mm 以下开始）`,
      })
    }
    if (rect.y + rect.height > SHEET_BODY_BOTTOM + 0.05) {
      const overTop = Math.max(rect.y, SHEET_BODY_BOTTOM)
      const strip: Region = {
        page: rect.page,
        x: rect.x,
        y: overTop,
        width: rect.width,
        height: Math.max(2, rect.y + rect.height - overTop),
      }
      addConflict({
        id: `bot-oob-${ref.kind}-${ref.id}-${ref.index ?? 0}`,
        kind: 'out_of_bounds',
        severity: 'error',
        page: rect.page,
        rect: strip,
        targets: [ref],
        message: `${label} 超出底边 ${SHEET_BODY_BOTTOM}mm（超出 ${Math.round((rect.y + rect.height - SHEET_BODY_BOTTOM) * 10) / 10}mm）`,
      })
    }
    if (rect.x < bounds.left - 0.05 || rect.x + rect.width > bounds.right + 0.05) {
      addConflict({
        id: `col-oob-${ref.kind}-${ref.id}-${ref.index ?? 0}`,
        kind: 'out_of_bounds',
        severity: 'error',
        page: rect.page,
        rect,
        targets: [ref],
        message: `${label} 横向超出所属栏范围`,
      })
    }
  }

  // Pairwise intersection check
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j]
      if (a.ref.kind === 'question' && b.ref.kind === 'question' && a.ref.id === b.ref.id) continue
      const inter = intersectionRect(a.rect, b.rect)
      if (!inter) continue
      addConflict({
        id: `overlap-${i}-${j}`,
        kind: 'overlap',
        severity: 'error',
        page: inter.page,
        rect: inter,
        targets: [a.ref, b.ref],
        message: `${a.label} 与 ${b.label} 区域重叠`,
      })
    }
  }

  // Duplicate question numbers check
  const seenNumbers = new Map<string, ConflictTargetRef[]>()
  for (const q of template.questions) {
    const nums = q.group_items ? q.group_items.map(i => i.number) : q.parts ? q.parts.map(p => p.number) : [q.number]
    const ref: ConflictTargetRef = q.type === 'subjective'
      ? { kind: 'question', id: q.id, page: q.regions[0]?.page }
      : { kind: 'objective_group', id: q.choice_group || q.id, page: q.regions[0]?.page }
    for (const n of nums) {
      const key = String(n)
      seenNumbers.set(key, [...(seenNumbers.get(key) || []), ref])
    }
  }
  for (const [num, refs] of seenNumbers) {
    if (refs.length > 1) {
      addConflict({
        id: `dup-num-${num}`,
        kind: 'duplicate_number',
        severity: 'error',
        page: refs[0]?.page,
        targets: refs,
        message: `题号 ${num} 重复出现`,
      })
    }
  }

  // Scoring step divisibility check for subjective
  if (!template.statistics_mode) {
    for (const q of template.questions) {
      if (q.type !== 'subjective') continue
      const pointsCents = Math.round((Number(q.points) || 0) * 100)
      const stepCents = Math.round((Number(q.step ?? 0.5) || 0.5) * 100)
      if (pointsCents <= 0) {
        addConflict({
          id: `points-${q.id}`,
          kind: 'config',
          severity: 'error',
          page: q.regions[0]?.page,
          targets: [{ kind: 'question', id: q.id }],
          message: `第${q.number}题分值须大于 0`,
        })
      } else if (stepCents > 0 && pointsCents % stepCents !== 0) {
        addConflict({
          id: `step-${q.id}`,
          kind: 'config',
          severity: 'error',
          page: q.regions[0]?.page,
          targets: [{ kind: 'question', id: q.id }],
          message: `第${q.number}题满分（${q.points}）不能被步长（${q.step ?? 0.5}）整除`,
        })
      }
    }
  }

  return {
    conflicts,
    hasBlockingForPublish: conflicts.length > 0,
    targetMessages,
    byPage: page => conflicts.filter(c => c.page === page),
  }
}
