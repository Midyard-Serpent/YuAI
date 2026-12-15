<template>
  <div v-if="modelValue" class="fixed inset-0 z-[110] flex items-center justify-center p-4">
    <div class="absolute inset-0 bg-black/60 backdrop-blur-sm" @click="close"></div>
    <div class="relative bg-white rounded-xl shadow-2xl w-full max-w-3xl max-h-[88vh] flex flex-col overflow-hidden">
      <div class="px-6 py-4 border-b border-gray-100 bg-gray-50 flex justify-between items-center shrink-0">
        <h3 class="text-lg font-bold text-gray-900">🔍 LoreCodex 叙事树检索</h3>
        <button @click="close" class="text-gray-400 hover:text-red-500 text-2xl leading-none">&times;</button>
      </div>

      <div class="p-5 flex-1 overflow-y-auto space-y-4">
        <div class="flex flex-wrap gap-2">
          <input
            v-model="query"
            @keyup.enter="runSearch"
            placeholder="输入关键词、角色名或别名…"
            class="flex-1 min-w-[200px] rounded border border-gray-300 px-3 py-1.5 text-sm"
          />
          <select v-model="mode" class="rounded border border-gray-300 px-2.5 py-1.5 text-sm">
            <option value="diversity">时间桶均衡</option>
            <option value="rarity">低频伏笔优先</option>
            <option value="relevance">相关度优先</option>
          </select>
          <input
            v-model.number="maxOrder"
            type="number"
            min="1"
            placeholder="maxOrder"
            class="w-24 rounded border border-gray-300 px-2.5 py-1.5 text-sm"
            title="防剧透截止序号（留空查全库）"
          />
          <button @click="runSearch" :disabled="loading" class="px-4 py-1.5 bg-blue-600 text-white rounded text-sm hover:bg-blue-700 disabled:opacity-50">
            {{ loading ? '检索中…' : '检索' }}
          </button>
        </div>

        <div v-if="result" class="space-y-3">
          <div class="text-xs text-gray-500 bg-gray-50 border border-gray-200 rounded px-3 py-2">
            命中 <strong>{{ result.totalMatched }}</strong> 个连续场景 ｜ {{ result.distributionFooter }}
          </div>
          <div v-for="h in result.hits" :key="h.nodeId" class="p-3.5 bg-white border border-gray-200 rounded-lg space-y-1.5">
            <div class="flex justify-between items-center text-xs">
              <strong class="text-gray-900">[序{{ h.order }}][{{ h.series }}][{{ h.mood }}] {{ h.workTitle }} · {{ h.arcTitle }}</strong>
              <span class="text-gray-400 font-mono">score={{ h.score }} · {{ h.charCount }}字</span>
            </div>
            <p class="text-xs text-gray-600 leading-relaxed whitespace-pre-wrap">{{ h.text.slice(0, 420) }}{{ h.text.length > 420 ? '…' : '' }}</p>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref } from 'vue'
import { useApi } from '../composables/useApi'

const props = defineProps({
  modelValue: Boolean,
  packId: { type: String, default: 'demo' }
})
const emit = defineEmits(['update:modelValue'])
const { get } = useApi()

const query = ref('')
const mode = ref('diversity')
const maxOrder = ref(null)
const loading = ref(false)
const result = ref(null)

async function runSearch() {
  if (!query.value.trim()) return
  loading.value = true
  try {
    const params = new URLSearchParams({ q: query.value.trim(), mode: mode.value, limit: '8' })
    if (maxOrder.value) params.set('maxOrder', String(maxOrder.value))
    result.value = await get(`/packs/${encodeURIComponent(props.packId)}/search?${params.toString()}`)
  } finally {
    loading.value = false
  }
}

const close = () => emit('update:modelValue', false)
</script>
