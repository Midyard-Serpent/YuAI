<template>
  <div v-if="modelValue" class="fixed inset-0 z-[110] flex items-center justify-center p-4">
    <div class="absolute inset-0 bg-black/60 backdrop-blur-sm" @click="close"></div>
    <div class="relative bg-white rounded-xl shadow-2xl w-full max-w-4xl max-h-[88vh] flex flex-col overflow-hidden">
      <div class="px-6 py-4 border-b border-gray-100 bg-gray-50 flex justify-between items-center shrink-0">
        <h3 class="text-lg font-bold text-gray-900">📡 请求遥测与缓存命中观测</h3>
        <div class="flex items-center gap-3">
          <button @click="load" class="text-xs px-2.5 py-1 border border-gray-300 rounded bg-white hover:bg-gray-50">刷新</button>
          <button @click="close" class="text-gray-400 hover:text-red-500 text-2xl leading-none">&times;</button>
        </div>
      </div>

      <div class="px-6 py-2.5 border-b border-gray-100 bg-gray-50/70 flex flex-wrap gap-4 text-[11px] text-gray-600 shrink-0">
        <span>总请求：<b>{{ rows.length }}</b></span>
        <span>平均 TTFT：<b>{{ summary.avgTtft }}ms</b></span>
        <span>缓存命中率：<b>{{ summary.cachePct }}%</b></span>
        <span>思考占比：<b>{{ summary.thoughtPct }}%</b></span>
        <span>累计输出：<b>{{ summary.totalComp }}</b> tok</span>
      </div>

      <div class="p-4 flex-1 overflow-auto">
        <table class="w-full text-xs border-collapse">
          <thead>
            <tr class="bg-gray-50 text-left text-gray-600">
              <th class="p-2 border-b border-gray-200">阶段 / 流量</th>
              <th class="p-2 border-b border-gray-200">协议 / 模型</th>
              <th class="p-2 border-b border-gray-200">Prompt / Cached</th>
              <th class="p-2 border-b border-gray-200">Thought / Comp (占比)</th>
              <th class="p-2 border-b border-gray-200">TTFT / 总耗时</th>
              <th class="p-2 border-b border-gray-200">状态 / 结束</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in rows" :key="r.id" class="border-b border-gray-100 hover:bg-gray-50/70">
              <td class="p-2">{{ r.stage }} ({{ r.traffic }})</td>
              <td class="p-2 font-mono">{{ r.provider }} · {{ r.model }}</td>
              <td class="p-2 font-mono">{{ r.promptTokens }} / {{ r.cachedTokens }} ({{ ((r.cacheHitRate || 0) * 100).toFixed(0) }}%)</td>
              <td class="p-2 font-mono">{{ r.thoughtTokens || 0 }} / {{ r.completionTokens || 0 }} ({{ ((r.thoughtRatio || 0) * 100).toFixed(0) }}%)</td>
              <td class="p-2 font-mono">{{ r.ttftMs || 0 }}ms / {{ r.latencyMs }}ms</td>
              <td class="p-2" :class="r.ok ? 'text-green-600' : 'text-red-600'">{{ r.ok ? (r.finishReason || 'OK') : r.error }}</td>
            </tr>
            <tr v-if="!rows.length">
              <td colspan="6" class="p-6 text-center text-gray-400">暂无请求遥测记录</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch } from 'vue'
import { useApi } from '../composables/useApi'

const props = defineProps({ modelValue: Boolean })
const emit = defineEmits(['update:modelValue'])
const { get } = useApi()
const rows = ref([])

const summary = computed(() => {
  const ok = rows.value.filter((r) => r.ok)
  const p = ok.reduce((s, r) => s + Number(r.promptTokens || 0), 0)
  const c = ok.reduce((s, r) => s + Number(r.cachedTokens || 0), 0)
  const t = ok.reduce((s, r) => s + Number(r.thoughtTokens || 0), 0)
  const o = ok.reduce((s, r) => s + Number(r.completionTokens || 0), 0)
  const ttfts = ok.map((r) => Number(r.ttftMs || 0)).filter((x) => x > 0)
  const avgTtft = ttfts.length ? Math.round(ttfts.reduce((s, x) => s + x, 0) / ttfts.length) : 0
  return {
    avgTtft,
    cachePct: p > 0 ? ((c / p) * 100).toFixed(1) : '0.0',
    thoughtPct: (t + o) > 0 ? ((t / (t + o)) * 100).toFixed(1) : '0.0',
    totalComp: o
  }
})

async function load() {
  rows.value = (await get('/telemetry?limit=40')) || []
}

watch(() => props.modelValue, (v) => { if (v) load() })
const close = () => emit('update:modelValue', false)
</script>
