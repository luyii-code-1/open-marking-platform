export type DraftValue={id:string;draft_version?:number}
export type DraftWrite<T>={value:T;request_id:string;base_version:number}
export type DraftConflictChoice = 'local' | 'server'
export type DraftConflictResolution = DraftConflictChoice | Readonly<Partial<Record<string, DraftConflictChoice>>>
export type DraftConflict = {
  key: string
  path: readonly string[]
  local: unknown
  server: unknown
  questionNumber?: string
  kind?: 'order'
}
type JsonRecord = Record<string, unknown>

const serverFields = new Set(['id', 'group_id', 'status', 'revision', 'draft_version', 'draft_request_id', 'draft_signature', 'external_trials'])
const record = (value: unknown): value is JsonRecord => !!value && typeof value === 'object' && !Array.isArray(value)
const read = (object: JsonRecord, key: string) => Object.hasOwn(object, key) ? object[key] : undefined

function same(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => same(item, right[index]))
  }
  if (!record(left) || !record(right)) return false
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].every(key => same(read(left, key), read(right, key)))
}

function questionMap(value: unknown): Map<string, JsonRecord> | undefined {
  if (!Array.isArray(value) || !value.every(item => record(item) && typeof item.id === 'string')) return
  const items = new Map(value.map((item: JsonRecord) => [item.id as string, item]))
  if (items.size === value.length) return items
}

function questionNumber(question: JsonRecord | undefined) {
  const label = question?.print_label || question?.number
  return typeof label === 'string' || typeof label === 'number' ? String(label) : undefined
}

function combineQuestionOrder(first: string[], second: string[]) {
  const order = [...first]
  const included = new Set(order)
  let previous: string | undefined
  for (const [index, id] of second.entries()) {
    if (!included.has(id)) {
      const before = second.slice(index + 1).find(candidate => included.has(candidate))
      const afterIndex = previous === undefined ? -1 : order.indexOf(previous)
      const beforeIndex = before === undefined ? order.length : order.indexOf(before)
      order.splice(Math.max(afterIndex + 1, beforeIndex), 0, id)
      included.add(id)
    }
    previous = id
  }
  return order
}

function mergeDraft<T extends DraftValue>(base: T, local: T, server: T, choice?: DraftConflictResolution) {
  const conflicts: DraftConflict[] = []
  let unresolved = false

  function preferLocal(conflict: Omit<DraftConflict, 'key'>) {
    const key = JSON.stringify(conflict.path)
    conflicts.push({ ...conflict, key })
    const selected = typeof choice === 'string' ? choice : choice?.[key]
    if (selected !== 'local' && selected !== 'server') unresolved = true
    return selected === 'local'
  }

  function merge(original: unknown, editing: unknown, latest: unknown, path: string[], number?: string): unknown {
    if (path.length && same(editing, original)) return latest
    if (path.length && (same(latest, original) || same(editing, latest))) return editing
    if (path.length === 1 && path[0] === 'questions') {
      const before = questionMap(original), mine = questionMap(editing), theirs = questionMap(latest)
      if (before && mine && theirs) {
        const values = new Map<string, unknown>()
        for (const id of new Set([...theirs.keys(), ...mine.keys()])) {
          const result = merge(before.get(id), mine.get(id), theirs.get(id), [...path, id],
            questionNumber(before.get(id)) ?? questionNumber(mine.get(id)) ?? questionNumber(theirs.get(id)))
          if (result !== undefined) values.set(id, result)
        }
        const mineOrder = [...mine.keys()].filter(id => values.has(id))
        const theirOrder = [...theirs.keys()].filter(id => values.has(id))
        const shared = (id: string) => before.has(id) && mine.has(id) && theirs.has(id) && values.has(id)
        const baseOrder = [...before.keys()].filter(shared)
        const myShared = mineOrder.filter(shared), theirShared = theirOrder.filter(shared)
        const mineReordered = !same(myShared, baseOrder), theirsReordered = !same(theirShared, baseOrder)
        const orderLabels = (ids: string[]) => ids.map(id => questionNumber(before.get(id)) || id)
        const localFirst = mineReordered && (!theirsReordered || (!same(myShared, theirShared) && preferLocal({
          path: [...path, '$order'], kind: 'order', local: orderLabels(myShared), server: orderLabels(theirShared),
        })))
        const order = localFirst ? combineQuestionOrder(mineOrder, theirOrder) : combineQuestionOrder(theirOrder, mineOrder)
        return order.map(id => values.get(id))
      }
    }
    if ((original === undefined || record(original)) && record(editing) && record(latest)) {
      const baseObject = original ?? {}
      const keys = new Set([...Object.keys(baseObject), ...Object.keys(editing), ...Object.keys(latest)])
      return Object.fromEntries([...keys].map(field => [field, !path.length && serverFields.has(field)
        ? read(latest, field) : merge(read(baseObject, field), read(editing, field), read(latest, field), [...path, field], number)])
        .filter(([, value]) => value !== undefined))
    }
    return preferLocal({ path, local: editing, server: latest, questionNumber: number }) ? editing : latest
  }
  const value = merge(base, local, server, []) as T
  return { value, conflicts, unresolved }
}

// One writer per editor; edits made during a request remain pending for the next save.
export class DraftSaver<T extends DraftValue>{
  value:T
  dirty=false
  saving=false
  error=''
  savedAt=0
  private generation=0
  private pending?:DraftWrite<T>&{generation:number}
  private running?:Promise<T>
  private serverValue:T
  constructor(value:T,private write:(request:DraftWrite<T>)=>Promise<T>,private notify:()=>void){this.value=value;this.serverValue=structuredClone(value)}
  edit(value:T){this.value=value;this.generation++;this.dirty=true;this.error='';this.notify()}
  load(value:T){if(this.saving)throw new Error('草稿正在保存，请稍后切换');this.value=value;this.serverValue=structuredClone(value);this.generation++;this.pending=undefined;this.dirty=false;this.error='';this.savedAt=0;this.notify()}
  private newer(value:T){return value.id===this.value.id&&(value.draft_version??0)>(this.value.draft_version??0)}
  conflicts(value:T): DraftConflict[] {
    return this.dirty && this.newer(value) ? mergeDraft(this.serverValue,this.value,value).conflicts : []
  }
  receive(value:T,choice?:DraftConflictResolution):'ignored'|'conflict'|'updated'{
    if(this.saving||!this.newer(value))return 'ignored'
    const merged=this.dirty?mergeDraft(this.serverValue,this.value,value,choice):{value,unresolved:false}
    if(merged.unresolved)return 'conflict'
    this.serverValue=structuredClone(value);this.value=merged.value;this.generation++;this.pending=undefined
    this.dirty=!same(merged.value,value);this.error='';this.savedAt=Date.now();this.notify()
    return 'updated'
  }
  flush():Promise<T>{
    if(this.running)return this.running
    if(!this.dirty)return Promise.resolve(this.value)
    this.saving=true;this.error=''
    this.running=(async()=>{
      try{
        while(this.dirty){
          const job=this.pending||{value:structuredClone(this.value),request_id:crypto.randomUUID(),base_version:this.value.draft_version||0,generation:this.generation}
          this.pending=job
          const saved=await this.write(job)
          this.pending=undefined;this.savedAt=Date.now()
          this.serverValue=structuredClone(saved)
          this.dirty=this.generation!==job.generation
          this.value=this.dirty?{...this.value,id:saved.id,draft_version:saved.draft_version}:saved
          this.notify()
        }
        return this.value
      }catch(error){this.error=(error as Error).message;throw error}
      finally{this.saving=false;this.running=undefined;this.notify()}
    })()
    this.notify()
    return this.running
  }
}
