export const reviewExceptionCategory = {
  scan: '卷面扫描问题',
  answer: '作答问题',
  other: '其他问题',
} as const

export type ReviewExceptionCategory = keyof typeof reviewExceptionCategory
export const reviewExceptionOptions = (Object.entries(reviewExceptionCategory) as [ReviewExceptionCategory, string][]).map(([value, label]) => ({ value, label }))

export function reviewExceptionLabel(category?: ReviewExceptionCategory) {
  return category ? reviewExceptionCategory[category] || '未分类' : '未分类'
}
