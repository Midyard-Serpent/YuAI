import { ref } from 'vue'

export function useApi(API_BASE = '/api') {
  const isBusy = ref(false)
  const error = ref('')
  const successMsg = ref('')

  async function callJson(method, endpoint, body) {
    error.value = ''
    successMsg.value = ''
    isBusy.value = true
    try {
      const opts = { method, headers: { 'Content-Type': 'application/json' } }
      if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
        opts.body = JSON.stringify(body)
      }
      const res = await fetch(`${API_BASE}${endpoint}`, opts)
      const data = await res.json()
      if (!data.success) {
        throw new Error(data.error || '请求失败')
      }
      return data.data
    } catch (err) {
      error.value = `[Error] ${err.message}`
      throw err
    } finally {
      isBusy.value = false
    }
  }

  async function get(endpoint) {
    error.value = ''
    try {
      const res = await fetch(`${API_BASE}${endpoint}`)
      const data = await res.json()
      if (!data.success) throw new Error(data.error || '请求失败')
      return data.data
    } catch (err) {
      error.value = `[Error] ${err.message}`
      throw err
    }
  }

  const post = (endpoint, body = {}) => callJson('POST', endpoint, body)
  const put = (endpoint, body = {}) => callJson('PUT', endpoint, body)
  const del = (endpoint) => callJson('DELETE', endpoint)

  async function streamPost(endpoint, body = {}, { onThought, onChunk, onChapterSaved, onDone, onError } = {}) {
    error.value = ''
    successMsg.value = ''
    isBusy.value = true
    try {
      const res = await fetch(`${API_BASE}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, stream: true })
      })
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status}`)
      }
      const reader = res.body.getReader()
      const dec = new TextDecoder('utf-8')
      let carry = ''
      let curEvent = 'message'
      let donePayload = null

      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        carry += dec.decode(value, { stream: true })
        const lines = carry.split(/\r?\n/)
        carry = lines.pop() || ''

        for (const rawLine of lines) {
          const line = rawLine.trim()
          if (!line) continue
          if (line.startsWith('event:')) {
            curEvent = line.slice(6).trim()
          } else if (line.startsWith('data:')) {
            let payload
            try {
              payload = JSON.parse(line.slice(5).trim())
            } catch {
              continue
            }
            if (curEvent === 'thought' && onThought) onThought(payload.delta || '')
            else if (curEvent === 'chunk' && onChunk) onChunk(payload.delta || '')
            else if (curEvent === 'chapter_saved' && onChapterSaved) onChapterSaved(payload)
            else if (curEvent === 'done') {
              donePayload = payload
              if (onDone) onDone(payload)
            } else if (curEvent === 'error') {
              const errMsg = payload.error || '流式生成失败'
              if (onError) onError(errMsg)
              throw new Error(errMsg)
            }
          }
        }
      }
      return donePayload
    } catch (err) {
      error.value = `[Error] ${err.message}`
      throw err
    } finally {
      isBusy.value = false
    }
  }

  return {
    isBusy,
    error,
    successMsg,
    request: post,
    get,
    post,
    put,
    del,
    streamPost
  }
}
