<template>
  <div v-if="modelValue" class="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-0">
    <!-- 遮罩层用纯黑半透明 bg-black/60，避免 Abyss 主题下 --color-gray-900 被映射为白色导致发灰泛白 -->
    <div class="absolute inset-0 bg-black/60 backdrop-blur-sm transition-opacity" @click="close"></div>

    <div class="relative bg-white rounded-xl shadow-2xl w-full max-w-lg max-h-[90vh] flex flex-col overflow-hidden">
      <div class="px-6 py-4 border-b border-gray-100 bg-gray-50 flex justify-between items-center shrink-0">
        <h3 class="text-lg font-bold text-gray-900">⚙️ 连接与工作台设置</h3>
        <button @click="close" class="text-gray-400 hover:text-red-500 focus:outline-none text-2xl leading-none" title="关闭">&times;</button>
      </div>

      <div class="p-6 overflow-y-auto flex-1 space-y-6">
        <div>
          <h4 class="text-sm font-semibold text-gray-800 border-l-4 border-blue-500 pl-2 mb-4">模型与接口（默认 Gemini 原生 /v1beta）</h4>
          <div class="space-y-4">
            <div>
              <label class="block text-sm font-medium text-gray-800 mb-1">接口协议 (Provider)</label>
              <select v-model="settings.provider" class="w-full rounded-md border border-gray-300 px-3 py-2 text-sm">
                <option value="gemini-native">gemini-native (推荐 · /v1beta)</option>
                <option value="auto">auto (按 Base URL 自动判断)</option>
                <option value="openai-compat">openai-compat (/v1)</option>
              </select>
            </div>

            <div>
              <label class="block text-sm font-medium text-gray-800 mb-1">API 端点 (Base URL)</label>
              <input
                type="text"
                v-model="settings.baseUrl"
                placeholder="https://generativelanguage.googleapis.com/v1beta 或代理裸域名"
                class="w-full rounded-md border border-gray-300 px-3 py-2 text-sm outline-none"
              />
            </div>

            <div>
              <label class="block text-sm font-medium text-gray-800 mb-1">正文模型 (Prose Model)</label>
              <div class="flex gap-2 items-start">
                <div class="flex-1">
                  <ModelCombobox v-model="settings.proseModel" :options="modelList" placeholder="输入或选择正文模型..." />
                </div>
                <button
                  type="button"
                  @click="fetchModels"
                  :disabled="fetchingModels"
                  class="shrink-0 px-3 py-2 text-sm font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded-md hover:bg-blue-100 disabled:opacity-50 h-[38px]"
                >
                  {{ fetchingModels ? '拉取中…' : '拉取模型' }}
                </button>
              </div>
              <p v-if="modelFetchMsg" class="text-xs mt-1" :class="modelFetchOk ? 'text-green-600' : 'text-amber-600'">{{ modelFetchMsg }}</p>
            </div>

            <div>
              <label class="block text-sm font-medium text-gray-800 mb-1">辅助模型 (Aux Model：策划 / 大纲 / 记忆)</label>
              <ModelCombobox v-model="settings.auxModel" :options="modelList" placeholder="留空或选择辅助模型..." />
              <div class="mt-1.5">
                <button
                  type="button"
                  @click="showAuxEndpoint = !showAuxEndpoint"
                  class="text-[11px] text-blue-600 hover:text-blue-800"
                >
                  {{ showAuxEndpoint ? '▾ 收起辅助流量独立端点' : '▸ 配置辅助流量独立端点与密钥（可选，留空继承主端点）' }}
                </button>
              </div>
              <div v-if="showAuxEndpoint" class="mt-2 p-3 rounded-lg border border-gray-200 bg-gray-50/70 space-y-2.5">
                <div class="grid grid-cols-2 gap-2.5">
                  <div>
                    <label class="block text-[11px] font-medium text-gray-700 mb-1">Aux 协议 (留空继承)</label>
                    <select v-model="settings.auxProvider" class="w-full rounded border border-gray-300 px-2 py-1 text-xs bg-white">
                      <option value="">继承主协议</option>
                      <option value="gemini-native">gemini-native</option>
                      <option value="openai-compat">openai-compat</option>
                      <option value="auto">auto</option>
                    </select>
                  </div>
                  <div>
                    <label class="block text-[11px] font-medium text-gray-700 mb-1">Aux API Key (仅内存)</label>
                    <input
                      type="password"
                      v-model="settings.auxApiKey"
                      placeholder="留空继承主 Key 或 GEMINI_AUX_API_KEY"
                      class="w-full rounded border border-gray-300 px-2 py-1 text-xs outline-none bg-white"
                    />
                  </div>
                </div>
                <div>
                  <label class="block text-[11px] font-medium text-gray-700 mb-1">Aux Base URL (留空继承主端点)</label>
                  <input
                    type="text"
                    v-model="settings.auxBaseUrl"
                    placeholder="例如独立的 Flash 端点 URL..."
                    class="w-full rounded border border-gray-300 px-2 py-1 text-xs outline-none bg-white"
                  />
                </div>
              </div>
            </div>

            <div class="grid grid-cols-2 gap-3">
              <div>
                <label class="block text-xs font-medium text-gray-700 mb-1">思考深度 (Thinking)</label>
                <select v-model="settings.thinkingLevel" class="w-full rounded-md border border-gray-300 px-2.5 py-1.5 text-sm">
                  <option value="low">low</option>
                  <option value="medium">medium</option>
                  <option value="high">high</option>
                  <option value="auto">auto</option>
                </select>
              </div>
              <div>
                <label class="block text-xs font-medium text-gray-700 mb-1">输出上限 (Max Tokens)</label>
                <input type="number" v-model.number="settings.maxOutputTokens" step="1024" class="w-full rounded-md border border-gray-300 px-2.5 py-1.5 text-sm" />
              </div>
            </div>

            <div class="p-3 rounded-lg border border-blue-100 bg-blue-50/50 space-y-2.5">
              <div class="text-xs font-semibold text-blue-900">计费与上传优化策略（Gemini 原生适配）</div>
              <div class="grid grid-cols-2 gap-3">
                <div>
                  <label class="block text-xs font-medium text-gray-700 mb-1">API 计费模式</label>
                  <select v-model="settings.billingMode" class="w-full rounded-md border border-gray-300 px-2.5 py-1.5 text-sm bg-white">
                    <option value="balanced">balanced (均衡)</option>
                    <option value="per-request">per-request (按次省调用)</option>
                    <option value="per-token">per-token (按量省Token)</option>
                  </select>
                </div>
                <div>
                  <label class="block text-xs font-medium text-gray-700 mb-1">上传容量档位 (按次)</label>
                  <select v-model="settings.uploadBudget" class="w-full rounded-md border border-gray-300 px-2.5 py-1.5 text-sm bg-white">
                    <option value="compact">compact (~4.5万字)</option>
                    <option value="standard">standard (~12万字)</option>
                    <option value="deep">deep (~32万字)</option>
                  </select>
                </div>
              </div>
              <p class="text-[11px] text-gray-600 leading-relaxed">
                <template v-if="settings.billingMode === 'per-request'">
                  按次优化：启用「一体化蓝图 + L2整篇直灌 + L3全量前文 + 按幕批量连写 + 思考内化消套话」，测连通常走零计数 /models 端点。
                </template>
                <template v-else-if="settings.billingMode === 'per-token'">
                  按量优化：启用「显式 Prefix Cache + 紧凑召回/记忆裁剪 + 分级思考预算 + 局部段落 Span Polish」。
                </template>
                <template v-else>
                  均衡模式：保持逐章流式撰写、静态前缀缓存友好与按需结构化记忆更新。
                </template>
              </p>
            </div>

            <div>
              <label class="block text-sm font-medium text-gray-800 mb-1">API Key（仅传至本机后端内存，不存浏览器）</label>
              <input
                type="password"
                v-model="settings.apiKey"
                class="w-full rounded-md border border-gray-300 px-3 py-2 text-sm outline-none"
                placeholder="留空则沿用后端环境变量或 .env.local 已配密钥"
              />
            </div>

            <div class="flex items-center gap-2 pt-1">
              <button
                type="button"
                @click="testConnection"
                :disabled="testing"
                class="shrink-0 px-3 py-1.5 text-sm font-medium text-purple-700 bg-purple-50 border border-purple-200 rounded-md hover:bg-purple-100 disabled:opacity-50"
              >
                {{ testing ? '测试中…' : '🔌 测试连通' }}
              </button>
              <span v-if="testResult" class="text-xs" :class="testResult.ok ? 'text-green-600' : 'text-red-600'">
                {{ testResult.ok ? `✓ 连通成功 (${testResult.latencyMs}ms): ${testResult.sample}` : `✕ ${testResult.error}` }}
              </span>
            </div>

            <div class="p-3 rounded-lg border border-gray-200 bg-gray-50/70 space-y-2.5">
              <div class="flex items-center justify-between">
                <span class="text-xs font-semibold text-gray-800">快捷档位快照与跨端迁移（不含密钥）</span>
                <div class="flex items-center gap-1.5">
                  <button type="button" @click="exportConfigJson" class="text-[11px] px-2 py-0.5 border border-gray-300 rounded bg-white hover:bg-gray-100">导出 JSON</button>
                  <label class="text-[11px] px-2 py-0.5 border border-gray-300 rounded bg-white hover:bg-gray-100 cursor-pointer">
                    导入 JSON
                    <input type="file" accept=".json,application/json" class="hidden" @change="importConfigJson" />
                  </label>
                </div>
              </div>
              <div class="flex gap-2">
                <input
                  type="text"
                  v-model="snapshotName"
                  placeholder="输入档位名称（如：4N按次流）..."
                  class="flex-1 rounded border border-gray-300 px-2.5 py-1 text-xs bg-white outline-none"
                />
                <button
                  type="button"
                  @click="saveSnapshot"
                  class="px-2.5 py-1 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100"
                >
                  存为快照
                </button>
              </div>
              <div v-if="savedProfiles.length" class="flex flex-wrap gap-1.5">
                <div
                  v-for="prof in savedProfiles"
                  :key="prof.id"
                  class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-gray-300 bg-white text-[11px]"
                >
                  <button type="button" @click="applySnapshot(prof)" class="text-gray-800 hover:text-blue-600 font-medium" title="一键应用此档位">{{ prof.name }}</button>
                  <button type="button" @click="removeSnapshot(prof.id)" class="text-gray-400 hover:text-red-500 ml-0.5" title="删除快照">&times;</button>
                </div>
              </div>
              <p v-if="profileMsg" class="text-[11px] text-green-600">{{ profileMsg }}</p>
            </div>
          </div>
        </div>

        <div>
          <h4 class="text-sm font-semibold text-gray-800 border-l-4 border-purple-500 pl-2 mb-4">界面主题 (Themes)</h4>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <button
              type="button"
              @click="settings.theme = 'original'"
              class="p-3 text-left border rounded-lg transition-all focus:outline-none"
              :class="(!settings.theme || settings.theme === 'original') ? 'border-blue-500 bg-blue-50 ring-2 ring-blue-300' : 'border-gray-200 hover:border-blue-300 bg-white'"
            >
              <div class="font-bold text-sm text-gray-900">Original (纯净)</div>
              <div class="text-[11px] text-gray-500 mt-1">简洁明快浅色</div>
            </button>
            <button
              type="button"
              @click="settings.theme = 'latte'"
              class="p-3 text-left border rounded-lg transition-all focus:outline-none"
              :class="settings.theme === 'latte' ? 'border-blue-500 bg-blue-50 ring-2 ring-blue-300' : 'border-gray-200 hover:border-blue-300 bg-white'"
            >
              <div class="font-bold text-sm text-gray-900">Latte (拿铁)</div>
              <div class="text-[11px] text-gray-500 mt-1">浅色毛玻璃光晕</div>
            </button>
            <button
              type="button"
              @click="settings.theme = 'abyss'"
              style="background-color: #101014; color: #f1f5f9;"
              class="p-3 text-left border rounded-lg transition-all focus:outline-none"
              :class="settings.theme === 'abyss' ? 'border-[#5e6ad2] ring-2 ring-[#5e6ad2]' : 'border-gray-600 hover:border-gray-400'"
            >
              <div class="font-bold text-sm" style="color: #ffffff;">Abyss (深渊)</div>
              <div class="text-[11px] mt-1" style="color: #94a3b8;">深靛蓝护眼暗色</div>
            </button>
            <button
              type="button"
              @click="settings.theme = 'noel'"
              style="background: linear-gradient(135deg, #10241c 0%, #1c3127 55%, #3d1822 100%); color: #fdf6e7;"
              class="p-3 text-left border rounded-lg transition-all focus:outline-none"
              :class="settings.theme === 'noel' ? 'border-[#d4a853] ring-2 ring-[#d4a853]' : 'border-[#355849] hover:border-[#d4a853]'"
            >
              <div class="font-bold text-sm" style="color: #fdf6e7;">🎄 Noel (冬夜圣诞)</div>
              <div class="text-[11px] mt-1" style="color: #d9c59a;">松林壁炉 · 飘雪暖金暗色</div>
            </button>
          </div>
        </div>
      </div>

      <div class="px-6 py-4 border-t border-gray-200 bg-gray-50 flex justify-end space-x-3 shrink-0">
        <button @click="close" class="px-5 py-2 text-sm font-medium text-gray-900 bg-white border border-gray-300 rounded-md hover:bg-gray-50">取消</button>
        <button @click="saveAndClose" class="px-5 py-2 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 shadow-sm">
          保存并应用
        </button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, watch } from 'vue'
import { useSettings } from '../composables/useSettings'
import { useApi } from '../composables/useApi'
import ModelCombobox from './ModelCombobox.vue'

const props = defineProps({ modelValue: Boolean })
const emit = defineEmits(['update:modelValue', 'saved'])

const { settings } = useSettings()
const { get, post, del } = useApi()

const modelList = ref([])
const fetchingModels = ref(false)
const modelFetchMsg = ref('')
const modelFetchOk = ref(true)
const testing = ref(false)
const testResult = ref(null)
const showAuxEndpoint = ref(Boolean(settings.auxBaseUrl || settings.auxProvider))
const savedProfiles = ref([])
const snapshotName = ref('')
const profileMsg = ref('')

const close = () => emit('update:modelValue', false)

async function loadProfiles() {
  try {
    savedProfiles.value = (await get('/profiles')) || []
  } catch {}
}

watch(() => props.modelValue, (v) => {
  if (v) {
    profileMsg.value = ''
    loadProfiles()
  }
})

async function saveSnapshot() {
  const name = snapshotName.value.trim() || `${settings.proseModel || '档位'} (${settings.billingMode})`
  const res = await post('/profiles', {
    name,
    settings: {
      provider: settings.provider,
      baseUrl: settings.baseUrl,
      proseModel: settings.proseModel,
      auxModel: settings.auxModel,
      auxProvider: settings.auxProvider,
      auxBaseUrl: settings.auxBaseUrl,
      thinkingLevel: settings.thinkingLevel,
      maxOutputTokens: settings.maxOutputTokens,
      billingMode: settings.billingMode,
      uploadBudget: settings.uploadBudget
    }
  })
  savedProfiles.value = res.profiles || []
  snapshotName.value = ''
  profileMsg.value = `已保存档位快照「${name}」（不含任何 API Key）`
}

function applySnapshot(prof) {
  const s = (prof && prof.settings) || {}
  if (s.provider) settings.provider = s.provider
  if (s.baseUrl) settings.baseUrl = s.baseUrl
  if (s.proseModel) settings.proseModel = s.proseModel
  if (s.auxModel !== undefined) settings.auxModel = s.auxModel
  if (s.auxProvider !== undefined) settings.auxProvider = s.auxProvider
  if (s.auxBaseUrl !== undefined) settings.auxBaseUrl = s.auxBaseUrl
  if (s.thinkingLevel) settings.thinkingLevel = s.thinkingLevel
  if (s.maxOutputTokens) settings.maxOutputTokens = Number(s.maxOutputTokens)
  if (s.billingMode) settings.billingMode = s.billingMode
  if (s.uploadBudget) settings.uploadBudget = s.uploadBudget
  showAuxEndpoint.value = Boolean(settings.auxBaseUrl || settings.auxProvider)
  profileMsg.value = `已加载「${prof.name}」，点击“保存并应用”生效`
}

async function removeSnapshot(id) {
  const res = await del(`/profiles/${encodeURIComponent(id)}`)
  savedProfiles.value = res.profiles || []
}

async function exportConfigJson() {
  const data = await get('/settings/export')
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `yuai-settings-${new Date().toISOString().slice(0, 10)}.json`
  a.click()
  URL.revokeObjectURL(url)
  profileMsg.value = '已导出无密钥配置 JSON'
}

async function importConfigJson(ev) {
  const file = ev.target.files && ev.target.files[0]
  if (!file) return
  try {
    const parsed = JSON.parse(await file.text())
    const next = await post('/settings/import', { config: parsed })
    if (next.provider) settings.provider = next.provider
    if (next.baseUrl) settings.baseUrl = next.baseUrl
    if (next.proseModel) settings.proseModel = next.proseModel
    if (next.auxModel !== undefined) settings.auxModel = next.auxModel
    if (next.auxProvider !== undefined) settings.auxProvider = next.auxProvider || ''
    if (next.auxBaseUrl !== undefined) settings.auxBaseUrl = next.auxBaseUrl || ''
    if (next.thinkingLevel) settings.thinkingLevel = next.thinkingLevel
    if (next.maxOutputTokens) settings.maxOutputTokens = Number(next.maxOutputTokens)
    if (next.billingMode) settings.billingMode = next.billingMode
    if (next.uploadBudget) settings.uploadBudget = next.uploadBudget
    await loadProfiles()
    emit('saved')
    profileMsg.value = '配置导入并应用成功'
  } catch (e) {
    profileMsg.value = `导入失败: ${e.message}`
  } finally {
    ev.target.value = ''
  }
}

async function fetchModels() {
  fetchingModels.value = true
  modelFetchMsg.value = ''
  try {
    const data = await post('/models', {
      provider: settings.provider,
      baseUrl: settings.baseUrl,
      apiKey: settings.apiKey
    })
    modelList.value = data.models || []
    modelFetchOk.value = true
    modelFetchMsg.value = modelList.value.length ? `已获取 ${modelList.value.length} 个模型` : '端点未返回模型列表'
  } catch (e) {
    modelFetchOk.value = false
    modelFetchMsg.value = `拉取失败：${e.message}`
  } finally {
    fetchingModels.value = false
  }
}

async function testConnection() {
  testing.value = true
  testResult.value = null
  try {
    testResult.value = await post('/test-connection', {
      provider: settings.provider,
      baseUrl: settings.baseUrl,
      model: settings.proseModel,
      billingMode: settings.billingMode,
      apiKey: settings.apiKey || undefined
    })
  } catch (e) {
    testResult.value = { ok: false, error: e.message }
  } finally {
    testing.value = false
  }
}

async function saveAndClose() {
  await post('/settings', {
    provider: settings.provider,
    baseUrl: settings.baseUrl,
    proseModel: settings.proseModel,
    auxModel: settings.auxModel,
    auxProvider: settings.auxProvider || '',
    auxBaseUrl: settings.auxBaseUrl || '',
    auxApiKey: settings.auxApiKey || undefined,
    thinkingLevel: settings.thinkingLevel,
    maxOutputTokens: settings.maxOutputTokens,
    billingMode: settings.billingMode,
    uploadBudget: settings.uploadBudget,
    apiKey: settings.apiKey || undefined
  })
  emit('saved')
  close()
}
</script>
