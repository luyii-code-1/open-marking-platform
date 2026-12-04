import { argon2id, sha256 } from 'hash-wasm'

export type Challenge = {
  id: string
  salt: string
  target: string
  memory_kib: number
  time_cost: number
  parallelism: number
  search_space: number
  estimated_seconds: number
  expires_in: number
}

export async function solveChallenge(challenge: Challenge, progress: (attempted: number) => void) {
  const { salt, target, memory_kib, time_cost, parallelism, search_space } = challenge
  if (!/^(?:[a-f0-9]{2}){8,64}$/.test(salt) || !/^[a-f0-9]{64}$/.test(target)
    || !Number.isSafeInteger(memory_kib) || memory_kib < 8 || memory_kib > 65536
    || !Number.isSafeInteger(time_cost) || time_cost < 1 || time_cost > 16
    || parallelism !== 1
    || !Number.isSafeInteger(search_space) || search_space < 1 || search_space > 8192) {
    throw new Error('无法识别验证参数。')
  }
  const saltBytes = Uint8Array.from(salt.match(/../g)!, pair => Number.parseInt(pair, 16))
  const password = new Uint8Array(4)
  const view = new DataView(password.buffer)
  let lastProgress = 0
  for (let candidate = 0; candidate < search_space; candidate++) {
    view.setUint32(0, candidate)
    const output = await argon2id({
      password, salt: saltBytes, memorySize: memory_kib, iterations: time_cost,
      parallelism, hashLength: 32, outputType: 'binary',
    })
    if (await sha256(output) === target) {
      return Array.from(output, byte => byte.toString(16).padStart(2, '0')).join('')
    }
    const now = performance.now()
    if (now - lastProgress > 150) {
      lastProgress = now
      progress(candidate + 1)
    }
  }
  throw new Error('验证未完成，请重试。')
}
