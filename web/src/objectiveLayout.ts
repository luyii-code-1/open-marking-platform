import type { Question, Region, Template } from './api'
import { SHEET_BODY_BOTTOM, sheetBodyTop } from './sheetRegions'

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

type Layout = { columns: number; startPage: number; order?: 'row'|'column' }
export const defaultObjectiveOrder = 'column'
export const compactChoice = { width: 4, height: 2.3, pitch: 4.8, rowHeight: 4.6, optionPitch: 5 }
const choiceWidth = (options: number) => 12 + (options - 1) * compactChoice.optionPitch
export function choiceCenters(question: Question, region: Region) {
  if (question.choice_style === 'compact') return [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.slice(0, question.options)].map((letter,index)=>({letter,x:region.x+9+index*compactChoice.optionPitch,y:region.y+2.4}))
  const compact = question.choice_style === 'bracket'
  return [...answerLetters.slice(0, question.options)].map((letter, index) => ({ letter, x: region.x + (compact ? 14 + index * 9.5 : 12 + index * Math.min(12, (region.width - 12) / question.options)), y: region.y + (compact ? 3 : 7) }))
}
const overlaps = (a: Region, b: Region) => a.page === b.page && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
export function arrangeObjective(template: Template, ids: string[], { columns, startPage, order = defaultObjectiveOrder }: Layout) {
  const selected = new Set(ids), target = template.questions.filter(q => selected.has(q.id)).sort((a, b) => a.number - b.number)
  if (!target.length || target.some(q => q.type === 'subjective')) throw new Error('请选择需要排布的客观题')
  if (!Number.isInteger(columns) || columns < 0 || columns > 10 || !Number.isInteger(startPage) || startPage < 1 || startPage > template.sides) throw new Error('排布列数或起始面无效')
  const paperWidth = template.paper === 'A3' ? 420 : 210, panels = template.paper === 'A3' ? template.sheet_columns || 2 : 1, gap = 3
  const panelWidth = (paperWidth-24-(panels-1)*8)/panels
  const packGroups = columns === 0 && order === 'column'
  const widest = Math.max(...target.map(q => choiceWidth(q.options)))
  if (columns === 0 && !packGroups) {
    columns = Math.min(4, Math.max(1, Math.floor((panelWidth + gap) / (widest + gap + 6))))
  }
  const fixedWidth = packGroups ? panelWidth : Math.floor(((panelWidth - (columns - 1) * gap) / columns) * 10) / 10
  if (fixedWidth < widest) {
    throw new Error(packGroups ? '当前题卡栏内放不下选项，请调整纸型或题卡分栏' : '当前题卡栏内放不下选项，请减少客观题列数')
  }
  const occupied = [...template.questions.filter(q => !selected.has(q.id)).flatMap(q => q.regions),...(template.forbidden_regions||[]),...(template.print_notes||[])]
  const positions = new Map<string, { region: Region; group: string }>()
  const rowsPerBlock = order === 'row' ? 1 : 5
  const blockPitch = order === 'row' ? compactChoice.pitch : 27
  const blockHeight = (rowsPerBlock - 1) * compactChoice.pitch + compactChoice.rowHeight
  const bottom = SHEET_BODY_BOTTOM
  for (let page = startPage; page <= template.sides && positions.size < target.length; page++) {
    for (let panel = 0; panel < panels && positions.size < target.length; panel++) {
      const top = sheetBodyTop(template, page, panel)
      const panelLeft = 12 + panel * (panelWidth + 8)
      const panelRight = panelLeft + panelWidth
      const minHeight = packGroups ? compactChoice.rowHeight : blockHeight
      let prevBandColumns: { x: number; width: number }[] | undefined
      for (let blockIndex = 0; top + blockIndex * blockPitch + minHeight <= bottom && positions.size < target.length; blockIndex++) {
        const y = Math.round((top + blockIndex * blockPitch) * 1000) / 1000
        if (packGroups) {
          const bandStart = Math.ceil((panelLeft - 1e-8) * 1000) / 1000
          const bandEnd = Math.floor((panelRight + 1e-8) * 1000) / 1000
          const band: { members: Question[]; minWidth: number; height: number; x: number }[] = []
          let cursor = bandStart
          let nextIndex = positions.size
          let hadObstacle = false
          while (nextIndex < target.length) {
            const members = target.slice(nextIndex, nextIndex + rowsPerBlock)
            const count = members.length
            const minWidth = Math.max(...members.map(q => choiceWidth(q.options)))
            const height = (count - 1) * compactChoice.pitch + compactChoice.rowHeight
            if (y + height > bottom) break
            const block = { page, x: cursor, y, width: minWidth, height }
            let obstacle = occupied.find(region => overlaps(region, block))
            while (obstacle && block.x + minWidth <= panelRight + 1e-8) {
              hadObstacle = true
              block.x = Math.ceil((obstacle.x + obstacle.width + gap - 1e-8) * 1000) / 1000
              obstacle = occupied.find(region => overlaps(region, block))
            }
            if (block.x + minWidth > panelRight + 1e-8) break
            band.push({ members, minWidth, height, x: block.x })
            cursor = block.x + minWidth + gap
            nextIndex += count
          }
          if (!band.length) continue
          let placements: { x: number; width: number }[]
          if (!hadObstacle) {
            const bandHeight = Math.max(...band.map(item => item.height))
            const fullBandClear = !occupied.some(region => overlaps(region, { page, x: bandStart, y, width: bandEnd - bandStart, height: bandHeight }))
            const isTrailing = nextIndex === target.length
            if (prevBandColumns && isTrailing && band.length < prevBandColumns.length
                && band.every((item, i) => item.minWidth <= prevBandColumns![i].width + 1e-8)) {
              placements = band.map((_, i) => prevBandColumns![i])
            } else if (fullBandClear) {
              const totalWidth = Math.round((bandEnd - bandStart) * 1000) / 1000
              const used = band.reduce((sum, item) => sum + item.minWidth, 0) + (band.length - 1) * gap
              const add = Math.max(0, totalWidth - used) / band.length
              let offset = 0
              placements = band.map((item, i) => {
                const width = i === band.length - 1
                  ? Math.round((totalWidth - offset) * 1000) / 1000
                  : Math.round((item.minWidth + add) * 1000) / 1000
                const col = { x: Math.round((bandStart + offset) * 1000) / 1000, width }
                offset += width + gap
                return col
              })
              prevBandColumns = placements
            } else {
              placements = band.map(item => ({ x: item.x, width: item.minWidth }))
              prevBandColumns = undefined
            }
          } else {
            placements = band.map(item => ({ x: item.x, width: item.minWidth }))
            prevBandColumns = undefined
          }
          for (let i = 0; i < band.length; i++) {
            const { members } = band[i]
            const { x, width } = placements[i]
            const group = `rows-${members[0].id}`
            for (let row = 0; row < members.length; row++) {
              const rowY = Math.round((y + row * compactChoice.pitch) * 1000) / 1000
              positions.set(members[row].id, { region: { page, x, y: rowY, width, height: compactChoice.rowHeight }, group })
            }
          }
          continue
        }
        for (let column = 0; column < columns && positions.size < target.length; column++) {
          const members = target.slice(positions.size, positions.size + rowsPerBlock)
          const count = members.length
          const width = fixedWidth
          const height = (count - 1) * compactChoice.pitch + compactChoice.rowHeight
          if (y + height > bottom) break
          const block = { page, x: Math.round((panelLeft + column * (width + gap)) * 1000) / 1000, y, width, height }
          if (occupied.find(region => overlaps(region, block))) continue
          const group = order === 'row' ? target[0].id : `rows-${members[0].id}`
          for (let row = 0; row < count; row++) {
            const rowY = Math.round((y + row * compactChoice.pitch) * 1000) / 1000
            positions.set(members[row].id, { region: { page, x: block.x, y: rowY, width, height: compactChoice.rowHeight }, group })
          }
        }
      }
    }
  }
  if (positions.size < target.length) throw new Error(`剩余空间可放${positions.size}题，需要${target.length}题；请增加列数、启用背面或调整已有区域`)
  return template.questions.map(question => {
    const placement = positions.get(question.id)
    return placement ? { ...question, choice_style: 'compact' as const, choice_group: placement.group, shared_choice_frame: true, regions: [placement.region] } : question
  })
}

export function addObjective(template: Template, config: Layout & { numbers: string; type: 'single' | 'multiple'; options: number; points: number }, uuid = () => crypto.randomUUID()) {
  const numbers = parseQuestionNumbers(config.numbers), existing = new Set(template.questions.flatMap(q => q.parts?.map(p=>p.number)??[q.number]))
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
  const created: Question[] = numbers.map(number => ({ id: uuid(), number, type: config.type, options: config.options, points: statistics ? 0 : config.points, answer: [], rule: { mode: 'exact' }, regions: [], review_mode: 'single', threshold: 0 }))
  return arrangeObjective({ ...template, questions: [...template.questions, ...created].sort((a, b) => a.number - b.number) }, created.map(q => q.id), config)
}
