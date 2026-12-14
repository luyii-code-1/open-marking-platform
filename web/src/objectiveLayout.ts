import type { ObjectiveGroup, Question, Region, Template } from './api'
import { columnBounds, findOpenBandInColumns, intersects, measureNoteHeaderMetrics } from './sheetRegions'

export const answerLetters = 'ABCDEFG'
export function parseQuestionNumbers(input: string): number[] {
  const numbers: number[] = []
  for (const part of input.trim().replace(/[，、；;]/g, ',').replace(/[–—~～]/g, '-').split(/[\s,]+/).filter(Boolean)) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part)
    if (!match) throw new Error(`题号格式不正确：${part}`)
    const from = Number(match[1]), to = Number(match[2] || match[1])
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from || to - from > 500) throw new Error('题号须为正整数，范围按从小到大填写，每批不超过500题')
    for (let number = from; number <= to; number++) numbers.push(number)
    if (numbers.length > 500) throw new Error('每批不超过500题')
  }
  if (!numbers.length) throw new Error('请填写题号，例如 1-20,23,25-30')
  if (new Set(numbers).size !== numbers.length) throw new Error('填写的题号有重复')
  return numbers.sort((a, b) => a - b)
}

export function formatQuestionRanges(numbers: number[]): string {
  const clean = [...new Set(numbers.filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b)
  if (!clean.length) return ''
  const parts: string[] = []
  let start = clean[0], end = clean[0]
  for (const n of clean.slice(1)) {
    if (n === end + 1) end = n
    else {
      parts.push(start === end ? String(start) : `${start}–${end}`)
      start = end = n
    }
  }
  parts.push(start === end ? String(start) : `${start}–${end}`)
  return parts.join('、')
}

export function parseAnswer(question: Pick<Question, 'number' | 'type' | 'options'>, input: string, allowEmpty = true) {
  const value = input.trim().toUpperCase()
  if (!value && allowEmpty) return []
  if (!value || [...value].some(letter => !answerLetters.slice(0, question.options).includes(letter))) throw new Error(`第${question.number}题只能填写 ${answerLetters.slice(0, question.options)} 中的选项`)
  if (new Set(value).size !== value.length) throw new Error(`第${question.number}题答案重复`)
  if (question.type === 'single' && value.length !== 1) throw new Error(`第${question.number}题是单选题，只能填写一个答案`)
  return [...value].sort()
}

export function applyAnswers(questions: Question[], input: string) {
  const objective = questions.filter(q => q.type !== 'subjective').sort((a, b) => a.number - b.number)
  const source = input.trim().toUpperCase()
  if (!objective.length) throw new Error('请先创建客观题')
  if (!source) throw new Error('请粘贴答案')
  const lines = source.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  const numbered = lines.every(line => /^\d+\s*[.、:：\s]\s*[A-G]+$/.test(line))
  const answers = new Map<string, string[]>()
  if (numbered) {
    const seen = new Set<number>()
    for (const line of lines) {
      const [, numberText, text] = /^(\d+)\s*[.、:：\s]\s*([A-G]+)$/.exec(line)!
      const number = Number(numberText), question = objective.find(q => q.number === number)
      if (!question) throw new Error(`第${number}题不存在或不是客观题`)
      if (seen.has(number)) throw new Error(`第${number}题重复出现`)
      seen.add(number); answers.set(question.id, parseAnswer(question, text, false))
    }
    if (answers.size !== objective.length) throw new Error(`需要${objective.length}题答案，当前仅匹配${answers.size}题`)
  } else {
    const values = /^[A-G]+$/.test(source) && objective.every(q => q.type === 'single') ? [...source] : source.split(/[\s,，;；]+/).filter(Boolean)
    if (values.length !== objective.length) throw new Error(`需要${objective.length}题答案，当前有${values.length}项；多选题答案请用空格或换行分隔`)
    objective.forEach((q, index) => answers.set(q.id, parseAnswer(q, values[index], false)))
  }
  return questions.map(q => answers.has(q.id) ? { ...q, answer: answers.get(q.id)! } : q)
}

export const defaultObjectiveOrder = 'column'
export const compactChoice = {
  width: 4,
  height: 2.3,
  pitch: 4.4,
  rowHeight: 4.4,
  optionPitch: 5,
  bandPitch: 22.8,
  gap: 1.8,
  innerPadX: 0.8,
  padTop: 0.8,
  padBottom: 0.8,
}
export const choiceWidth = (options: number) => 12 + (Math.max(2, options) - 1) * compactChoice.optionPitch
export function choiceCenters(question: Question, region: Region) {
  if (question.choice_style === 'compact') return [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.slice(0, question.options)].map((letter, index) => ({ letter, x: region.x + 9 + index * compactChoice.optionPitch, y: region.y + 2.4 }))
  const compact = question.choice_style === 'bracket'
  return [...answerLetters.slice(0, question.options)].map((letter, index) => ({ letter, x: region.x + (compact ? 14 + index * 9.5 : 12 + index * Math.min(12, (region.width - 12) / question.options)), y: region.y + (compact ? 3 : 7) }))
}

const round3 = (n: number) => Math.round(n * 1000) / 1000

export function layoutObjectiveGroup(template: Template, rawGroup: ObjectiveGroup, members: Question[]): { group: ObjectiveGroup; questions: Question[] } {
  const sides = Math.max(1, template.sides || 1)
  const page = Math.max(1, Math.min(sides, rawGroup.page || 1))
  const bounds = columnBounds(template, page, rawGroup.x ?? 12, rawGroup.panel)
  const y = round3(Math.max(bounds.top, Number.isFinite(rawGroup.y) ? rawGroup.y : bounds.top))
  const order: 'column' | 'row' = rawGroup.order === 'row' ? 'row' : 'column'
  const forcedCols = Number.isInteger(rawGroup.columns) && (rawGroup.columns ?? 0) >= 0 && (rawGroup.columns ?? 0) <= 10 ? (rawGroup.columns ?? 0) : 0

  const sortedMembers = [...members].sort((a, b) => a.number - b.number || a.id.localeCompare(b.id))
  const numberLabel = formatQuestionRanges(sortedMembers.map(q => q.number))
  const { groupHeaderHeightMm } = measureNoteHeaderMetrics(numberLabel, rawGroup.note, bounds.width)
  const padTop = groupHeaderHeightMm > 0 ? groupHeaderHeightMm : compactChoice.padTop

  if (rawGroup.locked_regions && sortedMembers.length && sortedMembers.every(q => (q.regions || []).length)) {
    const rects = sortedMembers.flatMap(q => (q.regions || []).filter(r => r.page === page))
    if (rects.length) {
      const minY = Math.min(...rects.map(r => r.y))
      const maxY = Math.max(...rects.map(r => r.y + r.height))
      const nextY = round3(minY - padTop)
      return {
        group: {
          ...rawGroup,
          page,
          panel: bounds.panel,
          x: bounds.left,
          width: bounds.width,
          y: nextY,
          height: round3(maxY - nextY + compactChoice.padBottom),
          order,
          columns: forcedCols,
        },
        questions: sortedMembers,
      }
    }
  }

  const style: 'compact' = 'compact'
  if (!sortedMembers.length) {
    return {
      group: {
        ...rawGroup,
        locked_regions: undefined,
        page,
        panel: bounds.panel,
        x: bounds.left,
        width: bounds.width,
        y,
        height: round3(Math.max(9, padTop + 5.5)),
        order,
        columns: forcedCols,
      },
      questions: [],
    }
  }

  const innerLeft = bounds.left + compactChoice.innerPadX
  const innerWidth = Math.max(12, bounds.width - 2 * compactChoice.innerPadX)
  const gap = compactChoice.gap
  const positioned = new Map<string, Region>()
  let gridHeight = compactChoice.rowHeight

  if (order === 'row') {
    const widest = Math.max(...sortedMembers.map(q => choiceWidth(q.options)))
    const maxFit = Math.max(1, Math.floor((innerWidth + gap) / (widest + gap)))
    const cols = Math.max(1, Math.min(sortedMembers.length, forcedCols > 0 ? forcedCols : maxFit))
    const colW = round3((innerWidth - (cols - 1) * gap) / cols)
    sortedMembers.forEach((question, index) => {
      const colIdx = index % cols
      const rowIdx = Math.floor(index / cols)
      positioned.set(question.id, {
        page,
        x: round3(innerLeft + colIdx * (colW + gap)),
        y: round3(y + padTop + rowIdx * compactChoice.pitch),
        width: colW,
        height: compactChoice.rowHeight,
      })
    })
    const totalRows = Math.ceil(sortedMembers.length / cols)
    gridHeight = (totalRows - 1) * compactChoice.pitch + compactChoice.rowHeight
  } else {
    const chunks: Question[][] = []
    for (let i = 0; i < sortedMembers.length; i += 5) {
      chunks.push(sortedMembers.slice(i, i + 5))
    }
    const bands: { items: { chunk: Question[]; minW: number }[]; used: number }[] = []
    let idx = 0
    while (idx < chunks.length) {
      const items: { chunk: Question[]; minW: number }[] = []
      let used = 0
      while (idx < chunks.length) {
        const chunk = chunks[idx]
        const minW = Math.max(...chunk.map(q => choiceWidth(q.options)))
        const needed = items.length ? used + gap + minW : minW
        if (items.length && ((forcedCols > 0 && items.length >= forcedCols) || needed > innerWidth + 1e-8)) break
        items.push({ chunk, minW })
        used = needed
        idx++
      }
      bands.push({ items, used })
    }
    let prevCols: { x: number; w: number }[] | undefined
    let bandY = y + padTop
    for (let b = 0; b < bands.length; b++) {
      const { items, used } = bands[b]
      const isLast = b === bands.length - 1
      let placements: { x: number; w: number }[]
      if (prevCols && isLast && items.length < prevCols.length && items.every((item, i) => item.minW <= prevCols![i].w + 1e-8)) {
        placements = prevCols.slice(0, items.length)
      } else {
        const extra = Math.max(0, innerWidth - used)
        const add = extra / items.length
        let cursor = 0
        placements = items.map((item, i) => {
          const w = i === items.length - 1 ? round3(innerWidth - cursor) : round3(item.minW + add)
          const col = { x: round3(innerLeft + cursor), w }
          cursor += w + gap
          return col
        })
        prevCols = placements
      }
      items.forEach(({ chunk }, colIdx) => {
        const { x: colX, w: colW } = placements[colIdx]
        chunk.forEach((question, rowIdx) => {
          positioned.set(question.id, {
            page,
            x: colX,
            y: round3(bandY + rowIdx * compactChoice.pitch),
            width: colW,
            height: compactChoice.rowHeight,
          })
        })
      })
      if (!isLast) bandY += compactChoice.bandPitch
    }
    const lastRows = Math.max(...bands[bands.length - 1].items.map(item => item.chunk.length))
    gridHeight = (bands.length - 1) * compactChoice.bandPitch + (lastRows - 1) * compactChoice.pitch + compactChoice.rowHeight
  }

  const nextQuestions = sortedMembers.map(q => ({
    ...q,
    choice_group: rawGroup.id,
    shared_choice_frame: true,
    choice_style: template.statistics_sheet ? q.choice_style : style,
    regions: [positioned.get(q.id)!],
  }))
  const nextGroup: ObjectiveGroup = {
    ...rawGroup,
    page,
    panel: bounds.panel,
    x: bounds.left,
    width: bounds.width,
    y,
    height: round3(padTop + gridHeight + compactChoice.padBottom),
    order,
    columns: forcedCols,
  }
  delete nextGroup.locked_regions
  return { group: nextGroup, questions: nextQuestions }
}

export function syncObjectiveGroups(template: Template, repack = true): Template {
  if (template.external_sheet) return template
  const objective = template.questions.filter(q => q.type !== 'subjective')
  const groups: ObjectiveGroup[] = []
  const seen = new Set<string>()
  for (const g of template.objective_groups || []) {
    if (!g?.id || seen.has(g.id)) continue
    seen.add(g.id)
    groups.push({ ...g })
  }

  const groupMap = new Map(groups.map(g => [g.id, g]))
  const ungrouped = objective.filter(q => !q.choice_group || !groupMap.has(q.choice_group))
  const questionOverrides = new Map<string, Question>()

  if (ungrouped.length) {
    if (groups.length) {
      const target = groups[0]
      for (const q of ungrouped) {
        questionOverrides.set(q.id, { ...q, choice_group: target.id })
      }
    } else {
      const obstacles = [
        ...template.questions.filter(q => q.type === 'subjective').flatMap(q => q.regions || []),
        ...(template.print_notes || []),
        ...(template.forbidden_regions || []),
      ]
      const sorted = [...ungrouped].sort((a, b) => {
        const ra = a.regions?.[0], rb = b.regions?.[0]
        const pa = ra?.page ?? 1, pb = rb?.page ?? 1
        if (pa !== pb) return pa - pb
        const ca = columnBounds(template, pa, ra?.x ?? 12).panel, cb = columnBounds(template, pb, rb?.x ?? 12).panel
        if (ca !== cb) return ca - cb
        const ya = ra?.y ?? 0, yb = rb?.y ?? 0
        return ya !== yb ? ya - yb : a.number - b.number
      })
      const clusters: { page: number; panel: number; bounds: ReturnType<typeof columnBounds>; minY: number; maxY: number; items: Question[] }[] = []
      for (const q of sorted) {
        const r = q.regions?.[0]
        const p = r?.page ?? 1
        const b = columnBounds(template, p, r?.x ?? 12)
        const qy = r?.y ?? b.top
        const qBot = qy + (r?.height ?? compactChoice.rowHeight)
        const last = clusters[clusters.length - 1]
        if (!last || last.page !== p || last.panel !== b.panel) {
          clusters.push({ page: p, panel: b.panel, bounds: b, minY: qy, maxY: qBot, items: [q] })
          continue
        }
        const top = Math.min(last.minY, qy), bot = Math.max(last.maxY, qBot)
        const blocked = obstacles.some(obs => intersects(obs, { page: p, x: b.left, y: top, width: b.width, height: bot - top }))
        if (blocked) {
          clusters.push({ page: p, panel: b.panel, bounds: b, minY: qy, maxY: qBot, items: [q] })
        } else {
          last.minY = top
          last.maxY = bot
          last.items.push(q)
        }
      }
      for (const cluster of clusters) {
        const baseGid = cluster.items[0]?.id ? `group-${cluster.items[0].id}` : `group-${groups.length + 1}`
        const gid = seen.has(baseGid) ? `${baseGid}-${groups.length + 1}` : baseGid
        seen.add(gid)
        const firstR = cluster.items[0]?.regions?.[0], secondR = cluster.items[1]?.regions?.[0]
        const detectedOrder: 'column' | 'row' = firstR && secondR && Math.abs(firstR.y - secondR.y) < 1 && secondR.x > firstR.x ? 'row' : 'column'
        const grp: ObjectiveGroup = {
          id: gid,
          page: cluster.page,
          panel: cluster.panel,
          x: cluster.bounds.left,
          y: round3(Math.max(cluster.bounds.top, cluster.minY)),
          width: cluster.bounds.width,
          height: round3(Math.max(12, cluster.maxY - cluster.minY + 2)),
          order: detectedOrder,
          columns: 0,
        }
        groups.push(grp)
        groupMap.set(gid, grp)
        for (const q of cluster.items) {
          questionOverrides.set(q.id, { ...q, choice_group: gid })
        }
      }
    }
  }

  const nextQuestions = template.questions.map(q => questionOverrides.get(q.id) ?? q)
  const laidOutGroups: ObjectiveGroup[] = []
  const updatedById = new Map<string, Question>()

  for (const grp of groups) {
    const members = nextQuestions.filter(q => q.type !== 'subjective' && q.choice_group === grp.id)
    const result = layoutObjectiveGroup(
      template,
      repack ? { ...grp, locked_regions: undefined } : grp,
      members,
    )
    laidOutGroups.push(result.group)
    for (const q of result.questions) updatedById.set(q.id, q)
  }

  return {
    ...template,
    objective_groups: laidOutGroups,
    questions: nextQuestions.map(q => updatedById.get(q.id) ?? q),
  }
}

export function createObjectiveGroup(
  template: Template,
  page: number,
  options: { panel?: number; y?: number; order?: 'column' | 'row'; columns?: number; note?: string; id?: string } = {},
): { template: Template; group: ObjectiveGroup } {
  const targetPage = Math.max(1, Math.min(template.sides || 1, page || 1))
  const forced = options.panel !== undefined && options.y !== undefined ? columnBounds(template, targetPage, 12, options.panel) : null
  const open = forced ? null : findOpenBandInColumns(template, targetPage, 24)
  const slotPage = forced ? targetPage : open!.page
  const slotX = forced ? forced.left : open!.x
  const slotWidth = forced ? forced.width : open!.width
  const slotTop = forced ? forced.top : open!.top
  const slotY = forced ? options.y! : open!.y
  const slotPanel = forced ? forced.panel : columnBounds(template, slotPage, slotX).panel
  const id = options.id || crypto.randomUUID()
  const draftGroup: ObjectiveGroup = {
    id,
    page: slotPage,
    panel: slotPanel,
    x: slotX,
    y: round3(Math.max(slotTop, options.y ?? slotY)),
    width: slotWidth,
    height: 16,
    order: options.order ?? 'column',
    columns: options.columns ?? 0,
    ...(options.note ? { note: options.note } : {}),
  }
  const { group } = layoutObjectiveGroup(template, draftGroup, [])
  return {
    group,
    template: {
      ...template,
      layout_version: 3,
      objective_groups: [...(template.objective_groups || []), group],
    },
  }
}

export function moveObjectiveGroup(
  template: Template,
  groupId: string,
  target: { page?: number; x: number; y: number },
): Template {
  const synced = syncObjectiveGroups(template)
  const grp = synced.objective_groups?.find(g => g.id === groupId)
  if (!grp) return synced
  const page = Math.max(1, Math.min(synced.sides || 1, target.page ?? grp.page))
  const bounds = columnBounds(synced, page, target.x)
  const nextY = round3(Math.max(bounds.top, Math.min(bounds.bottom - 6, target.y)))
  const movedGroup: ObjectiveGroup = {
    ...grp,
    locked_regions: undefined,
    page,
    panel: bounds.panel,
    x: bounds.left,
    width: bounds.width,
    y: nextY,
  }
  return syncObjectiveGroups({
    ...synced,
    objective_groups: (synced.objective_groups || []).map(g => (g.id === groupId ? movedGroup : g)),
  })
}

export function addQuestionsToGroup(
  template: Template,
  groupId: string | null,
  config: { numbers: string; type: 'single' | 'multiple'; options: number; points: number; page?: number; order?: 'column' | 'row'; columns?: number },
  uuid = () => crypto.randomUUID(),
): { template: Template; group: ObjectiveGroup; created: Question[] } {
  const numbers = parseQuestionNumbers(config.numbers)
  const existing = new Set(template.questions.flatMap(q => q.parts?.map(p => p.number) ?? [q.number]))
  const duplicate = numbers.filter(number => existing.has(number))
  if (duplicate.length) throw new Error(`题号已存在：${duplicate.join('、')}`)
  const statistics = template.statistics_mode
  if (!['single', 'multiple'].includes(config.type) || !Number.isInteger(config.options) ||
      config.options < (statistics ? 2 : 3) || config.options > (statistics ? 26 : 7)) {
    throw new Error(statistics ? '请选择单选或多选，并设置 2 至 26 个选项' : '请选择单选或多选，并设置 3 至 7 个选项')
  }
  if (!statistics && (!Number.isFinite(config.points) || config.points <= 0 || Math.abs(config.points * 100 - Math.round(config.points * 100)) > 1e-7)) {
    throw new Error('分值须为最多两位小数的正数')
  }

  let base = syncObjectiveGroups(template)
  let targetGroup = groupId ? base.objective_groups?.find(g => g.id === groupId) : undefined
  if (!targetGroup) {
    const createdGroup = createObjectiveGroup(base, config.page ?? 1, {
      order: config.order ?? 'column',
      columns: config.columns ?? 0,
      id: uuid(),
    })
    base = createdGroup.template
    targetGroup = createdGroup.group
  }

  const created: Question[] = numbers.map(number => ({
    id: uuid(),
    number,
    type: config.type,
    options: config.options,
    points: statistics ? 0 : config.points,
    answer: [],
    rule: { mode: 'exact' },
    regions: [],
    review_mode: 'single',
    threshold: 0,
    choice_group: targetGroup!.id,
    choice_style: 'compact',
    shared_choice_frame: true,
  }))

  const next = syncObjectiveGroups({
    ...base,
    layout_version: 3,
    questions: [...base.questions, ...created].sort((a, b) => a.number - b.number),
  })
  return {
    template: next,
    group: next.objective_groups!.find(g => g.id === targetGroup!.id)!,
    created,
  }
}

export function deleteQuestionsAndSyncGroups(template: Template, deleteIds: Set<string>): Template {
  return syncObjectiveGroups({
    ...template,
    questions: template.questions.filter(q => !deleteIds.has(q.id)),
  })
}

export function moveQuestionsToGroup(template: Template, questionIds: Set<string>, targetGroupId: string): Template {
  if (!template.objective_groups?.some(g => g.id === targetGroupId)) return template
  return syncObjectiveGroups({
    ...template,
    questions: template.questions.map(q => (q.type !== 'subjective' && questionIds.has(q.id) ? { ...q, choice_group: targetGroupId } : q)),
  })
}

type Layout = { columns: number; startPage: number; order?: 'row' | 'column' }
export function arrangeObjective(template: Template, ids: string[], { columns, startPage, order = defaultObjectiveOrder }: Layout) {
  const selected = new Set(ids), target = template.questions.filter(q => selected.has(q.id)).sort((a, b) => a.number - b.number)
  if (!target.length || target.some(q => q.type === 'subjective')) throw new Error('请选择需要排布的客观题')
  if (!Number.isInteger(columns) || columns < 0 || columns > 10 || !Number.isInteger(startPage) || startPage < 1 || startPage > template.sides) throw new Error('排布列数或起始面无效')
  const synced = syncObjectiveGroups(template)
  const existingGroupIds = new Set(target.map(q => q.choice_group).filter((id): id is string => !!id && !!synced.objective_groups?.some(g => g.id === id)))
  let nextTemplate = synced
  if (existingGroupIds.size === 1) {
    const gid = [...existingGroupIds][0]
    nextTemplate = syncObjectiveGroups({
      ...synced,
      objective_groups: (synced.objective_groups || []).map(g => (g.id === gid ? { ...g, page: startPage, order, columns } : g)),
    })
  } else {
    const { template: withGroup, group } = createObjectiveGroup(synced, startPage, { order, columns })
    nextTemplate = syncObjectiveGroups({
      ...withGroup,
      questions: withGroup.questions.map(q => (selected.has(q.id) ? { ...q, choice_group: group.id } : q)),
    })
  }
  return nextTemplate.questions
}

export function addObjective(template: Template, config: Layout & { numbers: string; type: 'single' | 'multiple'; options: number; points: number }, uuid = () => crypto.randomUUID()) {
  return addQuestionsToGroup(template, null, {
    numbers: config.numbers,
    type: config.type,
    options: config.options,
    points: config.points,
    page: config.startPage,
    order: config.order,
    columns: config.columns,
  }, uuid).template.questions
}
