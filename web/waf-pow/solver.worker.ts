import { solveChallenge, type Challenge } from './solver'

type SolverResult = { attempted: number } | { proof: string } | { error: string }
const scope = self as unknown as {
  onmessage: ((event: MessageEvent<Challenge>) => void) | null
  postMessage(value: SolverResult): void
}

scope.onmessage = async ({ data }) => {
  try {
    const proof = await solveChallenge(data, attempted => scope.postMessage({ attempted }))
    scope.postMessage({ proof })
  } catch {
    scope.postMessage({ error: '此浏览器未能完成计算，请重试或更换浏览器。' })
  }
}
