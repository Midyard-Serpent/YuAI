import { reactive, watch } from 'vue'

const STORAGE_KEY = 'yuai-v2-ui-prefs'

const defaultSettings = {
  theme: 'original',
  packId: 'demo',
  presetPath: 'presets/gemini-fiction-v2.json',
  topic: '',
  series: '',
  lengthTier: '中篇',
  temperature: 1.0,
  mock: false,

  provider: 'gemini-native',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  proseModel: 'gemini-3.1-pro-preview',
  auxModel: 'gemini-3-flash-preview',
  auxProvider: '',
  auxBaseUrl: '',
  thinkingLevel: 'medium',
  maxOutputTokens: 32768,
  billingMode: 'balanced',
  uploadBudget: 'standard',
  apiKey: '', // 仅存当前前端内存，绝不写入 localStorage
  auxApiKey: '' // 仅存当前前端内存，绝不写入 localStorage
}

function loadInitial() {
  let saved = null
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null')
  } catch {
    saved = null
  }
  const merged = saved ? { ...defaultSettings, ...saved } : { ...defaultSettings }
  merged.apiKey = ''
  merged.auxApiKey = ''
  return merged
}

const settings = reactive(loadInitial())
let statusSynced = false

watch(
  settings,
  (v) => {
    try {
      const toPersist = { ...v }
      delete toPersist.apiKey
      delete toPersist.auxApiKey
      localStorage.setItem(STORAGE_KEY, JSON.stringify(toPersist))
    } catch {
      // 忽略存储受限异常
    }
  },
  { deep: true }
)

function syncFromBackendStatus(st) {
  if (!st || statusSynced) return
  statusSynced = true
  if (st.provider) settings.provider = st.provider
  if (st.baseUrl) settings.baseUrl = st.baseUrl
  if (st.proseModel) settings.proseModel = st.proseModel
  if (st.auxModel) settings.auxModel = st.auxModel
  if (st.auxProvider !== undefined) settings.auxProvider = st.auxProvider || ''
  if (st.auxBaseUrl !== undefined) settings.auxBaseUrl = st.auxBaseUrl || ''
  if (st.thinkingLevel) settings.thinkingLevel = st.thinkingLevel
  if (st.maxOutputTokens) settings.maxOutputTokens = Number(st.maxOutputTokens)
  if (st.defaultPack) settings.packId = st.defaultPack
  if (st.defaultPreset) settings.presetPath = st.defaultPreset
  if (st.mockDefault !== undefined) settings.mock = Boolean(st.mockDefault)
  if (st.billingMode) settings.billingMode = st.billingMode
  if (st.uploadBudget) settings.uploadBudget = st.uploadBudget
}

export function useSettings() {
  return { settings, syncFromBackendStatus }
}
