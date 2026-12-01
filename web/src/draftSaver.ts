export type DraftValue={id:string;draft_version?:number}
export type DraftWrite<T>={value:T;request_id:string;base_version:number}
type DraftConflictChoice = 'local' | 'server'
type JsonRecord = Record<string, unknown>

const serverFields = new Set(['id', 'group_id', 'status', 'revision', 'draft_version', 'draft_request_id', 'draft_signature', 'external_trials'])
const same = (left: unknown, right: unknown) => left === right || JSON.stringify(left) === JSON.stringify(right)
const record = (value: unknown): value is JsonRecord => !!value && typeof value === 'object' && !Array.isArray(value)

function questionMap(value: unknown): Map<string, JsonRecord> | undefined {
  if (!Array.isArray(value) || !value.every(item => record(item) && typeof item.id === 'string')) return
  const items = new Map(value.map((item: JsonRecord) => [item.id as string, item]))
  if (items.size === value.length) return items
}

function mergeDraft<T extends DraftValue>(base: T, local: T, server: T, choice?: DraftConflictChoice) {
  let conflict = false
  function merge(original: unknown, editing: unknown, latest: unknown, key = ''): unknown {
    if (key && same(editing, original)) return latest
    if (key && (same(latest, original) || same(editing, latest))) return editing
    if (key === 'questions') {
      const before = questionMap(original), mine = questionMap(editing), theirs = questionMap(latest)
      if (before && mine && theirs) {
        const order = new Set([...theirs.keys(), ...mine.keys()])
        return [...order].map(id => merge(before.get(id), mine.get(id), theirs.get(id), id)).filter(item => item !== undefined)
      }
    }
    if (record(original) && record(editing) && record(latest)) {
      const keys = new Set([...Object.keys(original), ...Object.keys(editing), ...Object.keys(latest)])
      return Object.fromEntries([...keys].map(field => [field, !key && serverFields.has(field)
        ? latest[field] : merge(original[field], editing[field], latest[field], field)])
        .filter(([, value]) => value !== undefined))
    }
    conflict = true
    return choice === 'local' ? editing : latest
  }
  const value = merge(base, local, server) as T
  return { value, conflict }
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
  receive(value:T,choice?:DraftConflictChoice):'ignored'|'conflict'|'updated'{
    if(this.saving||value.id!==this.value.id||(value.draft_version??0)<=(this.value.draft_version??0))return 'ignored'
    const merged=this.dirty?mergeDraft(this.serverValue,this.value,value,choice):{value,conflict:false}
    if(merged.conflict&&!choice)return 'conflict'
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
