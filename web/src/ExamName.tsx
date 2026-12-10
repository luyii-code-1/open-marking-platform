import type { Row } from './api'
import './exam-name.css'

export function ExamName({ name, id }: { name: string; id: string }) {
  return (
    <span className="exam-name">
      <span className="exam-name-text" title={name}>{name}</span>
      <span className="exam-name-id" title={id}> {id.slice(0, 8)}</span>
    </span>
  )
}

export function examOption({ id, name }: Row) {
  return { value: id, label: <ExamName id={id} name={name} />, searchText: `${name} ${id}` }
}
