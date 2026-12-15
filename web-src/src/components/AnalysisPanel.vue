<template>
  <div v-if="modelValue" class="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-0">
    <div class="absolute inset-0 bg-black/60 backdrop-blur-sm transition-opacity" @click="close"></div>

    <div class="relative bg-white rounded-xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden">
      <div class="px-6 py-4 border-b border-gray-100 bg-gray-50 flex justify-between items-center shrink-0">
        <h3 class="text-lg font-bold text-gray-900">
          📊 章节质量诊断报告 · {{ data?.chapterTitle || '' }}
        </h3>
        <button @click="close" class="text-gray-400 hover:text-red-500 focus:outline-none text-2xl leading-none">&times;</button>
      </div>

      <div class="p-6 overflow-y-auto flex-1 space-y-5" v-if="diag">
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div class="bg-gray-50 p-3 rounded border border-gray-100">
            <div class="text-xs text-gray-500 mb-1">成文字数</div>
            <div class="text-lg font-semibold text-gray-800">{{ diag.totalChars }}</div>
            <div v-if="data.targetChars" class="text-[11px] text-gray-400">目标约 {{ data.targetChars }}</div>
          </div>
          <div class="bg-gray-50 p-3 rounded border border-gray-100">
            <div class="text-xs text-gray-500 mb-1">对话占比</div>
            <div class="text-lg font-semibold text-gray-800">{{ (diag.dialogueRatio * 100).toFixed(1) }}%</div>
          </div>
          <div class="bg-gray-50 p-3 rounded border border-gray-100">
            <div class="text-xs text-gray-500 mb-1">套话命中</div>
            <div class="text-lg font-semibold" :class="diag.antiSlopTotal > 5 ? 'text-amber-600' : 'text-green-600'">
              {{ diag.antiSlopTotal }} 次
            </div>
          </div>
          <div class="bg-gray-50 p-3 rounded border border-gray-100">
            <div class="text-xs text-gray-500 mb-1">段落 / 句数</div>
            <div class="text-sm font-semibold text-gray-800">{{ diag.paragraphCount }} 段 / {{ diag.sentenceCount }} 句</div>
          </div>
        </div>

        <div>
          <h4 class="text-sm font-semibold text-gray-800 border-l-4 border-blue-500 pl-2 mb-2.5">套话与句式检查</h4>
          <div v-if="diag.antiSlopHits?.length" class="space-y-2">
            <div v-for="(h, i) in diag.antiSlopHits" :key="i" class="p-2.5 rounded bg-gray-50 border border-gray-200 text-xs flex justify-between items-start gap-3">
              <div>
                <span class="font-mono font-semibold text-gray-800">{{ h.pattern }}</span>
                <span v-if="h.samples?.length" class="text-gray-500 ml-2">例：{{ h.samples.join(' / ') }}</span>
              </div>
              <span class="px-2 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 shrink-0">{{ h.count }} 次</span>
            </div>
          </div>
          <div v-else class="text-xs text-green-700 bg-green-50 border border-green-200 rounded p-2.5">
            未检出预设防套话命中项。
          </div>
        </div>

        <div>
          <h4 class="text-sm font-semibold text-gray-800 border-l-4 border-purple-500 pl-2 mb-2.5">结构收尾与元词汇检查</h4>
          <div class="space-y-2 text-xs">
            <div class="p-2 rounded bg-gray-50 border border-gray-100 flex justify-between">
              <span>末尾标点闭合</span>
              <span :class="diag.hookCheck?.endsWithPunctuation ? 'text-green-600 font-semibold' : 'text-red-600 font-semibold'">
                {{ diag.hookCheck?.endsWithPunctuation ? '完整闭合' : '疑未闭合/可能截断' }}
              </span>
            </div>
            <div v-if="diag.hookCheck?.hookOverlap !== null" class="p-2 rounded bg-gray-50 border border-gray-100 flex justify-between">
              <span>章末钩子意象重合度</span>
              <span class="font-mono text-gray-700">{{ (diag.hookCheck.hookOverlap * 100).toFixed(0) }}%</span>
            </div>
            <div class="p-2 rounded bg-gray-50 border border-gray-100 flex justify-between">
              <span>说教收尾检测</span>
              <span :class="diag.hookCheck?.hasPreachingTail ? 'text-amber-600 font-semibold' : 'text-green-600'">
                {{ diag.hookCheck?.hasPreachingTail ? '检出疑似总结说教' : '干净' }}
              </span>
            </div>
            <div class="p-2 rounded bg-gray-50 border border-gray-100 flex justify-between">
              <span>标签 / 创作元词汇泄露</span>
              <span :class="diag.hasMetaLeak ? 'text-red-600 font-semibold' : 'text-green-600'">
                {{ diag.hasMetaLeak ? `检出 (${(diag.metaLeakSamples || []).join(', ')})` : '干净' }}
              </span>
            </div>
            <div v-if="diag.repeatedOpeners?.length" class="p-2 rounded bg-amber-50 border border-amber-200 text-amber-800">
              高频段首起手式：{{ diag.repeatedOpeners.map(r => `${r.head}(${r.count}次)`).join('、') }}
            </div>
          </div>
        </div>
      </div>

      <div v-else class="p-10 text-center text-gray-400 text-sm">暂无该章诊断数据</div>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'

const props = defineProps({
  modelValue: Boolean,
  data: Object
})
const emit = defineEmits(['update:modelValue'])

const diag = computed(() => props.data?.diagnostics || null)
const close = () => emit('update:modelValue', false)
</script>
