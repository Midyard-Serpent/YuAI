<template>
  <div class="h-full flex flex-col">
    <div class="space-y-3.5 mb-5">
      <div>
        <div class="flex items-center justify-between mb-1">
          <label class="text-xs font-semibold text-gray-700">作者包 (Author Pack)</label>
          <button
            type="button"
            @click="$emit('rebuild-pack')"
            :disabled="isBusy || !settings.packId"
            class="text-[11px] text-blue-600 hover:text-blue-800 disabled:opacity-40"
            title="重建当前作者包的三级叙事树索引"
          >
            重建索引
          </button>
        </div>
        <select v-model="settings.packId" class="w-full rounded-md border border-gray-300 text-sm py-1.5 px-2.5 focus:ring-blue-500 focus:border-blue-500">
          <option v-for="p in packs" :key="p.id" :value="p.id">
            {{ p.name }} ({{ p.id }}{{ p.built ? '' : ' · 未构建' }})
          </option>
        </select>
      </div>

      <div>
        <div class="flex items-center justify-between mb-1">
          <label class="text-xs font-semibold text-gray-700">创作预设 (Preset)</label>
          <button
            type="button"
            @click="$emit('open-preset-import')"
            class="text-[11px] text-purple-600 hover:text-purple-800"
          >
            + 导入 ST 预设
          </button>
        </div>
        <select v-model="settings.presetPath" class="w-full rounded-md border border-gray-300 text-sm py-1.5 px-2.5 focus:ring-blue-500 focus:border-blue-500">
          <option v-for="pr in presets" :key="pr.path" :value="pr.path">
            {{ pr.name }}
          </option>
        </select>
      </div>

      <div>
        <label class="block text-sm font-medium text-gray-800 mb-1">点题 (Topic)</label>
        <textarea
          v-model="settings.topic"
          rows="3"
          placeholder="例如：大雾封港之夜，守灯人与来客在值班室核对三年前的旧电报..."
          class="w-full rounded-md border border-gray-300 shadow-sm px-3 py-2 focus:ring-blue-500 focus:border-blue-500 text-sm"
        ></textarea>
      </div>

      <div>
        <label class="block text-sm font-medium text-gray-800 mb-1">沿用系列 (Series)</label>
        <input
          type="text"
          v-model="settings.series"
          placeholder="留空为原创，或填作者包内系列名..."
          class="w-full rounded-md border border-gray-300 shadow-sm px-3 py-1.5 focus:ring-blue-500 focus:border-blue-500 text-sm"
        />
      </div>

      <div class="flex items-center justify-between">
        <label class="text-sm font-medium text-gray-800 shrink-0">篇幅档位</label>
        <select v-model="settings.lengthTier" class="rounded-md border border-gray-300 text-sm py-1.5 pl-3 pr-8 focus:ring-blue-500 focus:border-blue-500 w-40">
          <option value="短篇">短篇 (3k-8k)</option>
          <option value="中篇">中篇 (8k-2w)</option>
          <option value="长篇">长篇 (2w+)</option>
        </select>
      </div>

      <div>
        <label class="flex justify-between items-center text-sm font-medium text-gray-800 mb-1">
          <span>温度 (Temperature)</span>
          <span class="text-gray-500 font-mono bg-gray-100 px-2 py-0.5 rounded text-xs w-11 text-center">{{ settings.temperature }}</span>
        </label>
        <input type="range" v-model.number="settings.temperature" min="0.3" max="1.4" step="0.05" class="w-full" />
        <div class="flex justify-between text-xs text-gray-500 mt-0.5">
          <span>收敛稳定</span>
          <span>发散活跃</span>
        </div>
      </div>
    </div>

    <div class="space-y-2.5 flex-grow">
      <div class="flex justify-between items-center mb-1">
        <div class="flex items-center gap-1.5">
          <h2 class="text-xs font-semibold text-gray-500 uppercase tracking-wider">创作执行流</h2>
          <span
            class="px-1.5 py-0.5 rounded text-[10px] font-medium"
            :class="settings.billingMode === 'per-request'
              ? 'bg-amber-100 text-amber-800'
              : (settings.billingMode === 'per-token' ? 'bg-emerald-100 text-emerald-800' : 'bg-gray-100 text-gray-600')"
          >
            {{ settings.billingMode === 'per-request' ? '按次省调用' : (settings.billingMode === 'per-token' ? '按量省Token' : '均衡') }}
          </span>
        </div>
        <button @click="$emit('open-library')" class="text-xs text-blue-600 hover:text-blue-800 font-medium">📚 作品库</button>
      </div>

      <template v-if="settings.billingMode === 'per-request'">
        <button
          @click="$emit('generate-blueprint')"
          :disabled="isBusy"
          :class="['w-full flex justify-center py-2 px-4 border border-transparent rounded-md shadow-sm text-sm font-medium text-white',
                   isBusy ? 'bg-amber-300 cursor-not-allowed' : 'bg-amber-600 hover:bg-amber-700']"
        >
          {{ isBusy && step === 'blueprint' ? '正在一次生成蓝图...' : '⚡ 一键全书蓝图（1次）' }}
        </button>

        <button
          @click="$emit('generate-batches')"
          :disabled="isBusy || !hasOutline"
          :class="['w-full flex justify-center py-2 px-4 border border-transparent rounded-md shadow-sm text-sm font-medium text-white',
                   (isBusy || !hasOutline) ? 'bg-purple-300 cursor-not-allowed' : 'bg-purple-600 hover:bg-purple-700']"
        >
          {{ isBusy && step === 'arc-batch' ? '正在按幕批量连写...' : '⚡ 按幕批量连写（省次数）' }}
        </button>
      </template>

      <button
        @click="$emit('generate-plan')"
        :disabled="isBusy"
        :class="['w-full flex justify-center py-2 px-4 border border-transparent rounded-md shadow-sm text-sm font-medium text-white',
                 isBusy ? 'bg-blue-300 cursor-not-allowed' : 'bg-blue-600 hover:bg-blue-700']"
      >
        {{ isBusy && step === 'plan' ? '正在构思策划...' : '① 新建并生成策划 (Plan)' }}
      </button>

      <button
        @click="$emit('generate-outline')"
        :disabled="isBusy || !hasPlan"
        :class="['w-full flex justify-center py-2 px-4 border border-transparent rounded-md shadow-sm text-sm font-medium text-white',
                 (isBusy || !hasPlan) ? 'bg-indigo-300 cursor-not-allowed' : 'bg-indigo-600 hover:bg-indigo-700']"
      >
        {{ isBusy && step === 'outline' ? '正在编织大纲...' : '② 拟定分章大纲 (Outline)' }}
      </button>

      <button
        @click="$emit('generate-all')"
        :disabled="isBusy || !hasOutline"
        :class="['w-full flex justify-center py-2 px-4 border border-transparent rounded-md shadow-sm text-sm font-medium text-white',
                 (isBusy || !hasOutline) ? 'bg-purple-300 cursor-not-allowed' : 'bg-purple-600 hover:bg-purple-700']"
      >
        {{ isBusy && step === 'chapters' ? '正在流式写稿...' : '③ 逐章写完正文 (Draft All)' }}
      </button>

      <hr class="my-3 border-gray-200" />

      <div class="grid grid-cols-2 gap-2">
        <button
          @click="$emit('assemble')"
          :disabled="isBusy || !hasDrafts"
          :class="['flex justify-center py-2 px-3 border border-gray-300 rounded-md shadow-sm text-xs font-medium text-gray-900 bg-white',
                   (isBusy || !hasDrafts) ? 'opacity-50 cursor-not-allowed' : 'hover:bg-gray-50']"
        >
          📘 汇总成书
        </button>
        <button
          @click="$emit('download-book')"
          :disabled="!hasWork"
          :class="['flex justify-center py-2 px-3 border border-gray-300 rounded-md shadow-sm text-xs font-medium text-gray-900 bg-white',
                   !hasWork ? 'opacity-50 cursor-not-allowed' : 'hover:bg-gray-50']"
        >
          ⬇ 导出成稿
        </button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { useSettings } from '../composables/useSettings'
const { settings } = useSettings()

defineProps({
  isBusy: Boolean,
  step: String,
  hasWork: Boolean,
  hasPlan: Boolean,
  hasOutline: Boolean,
  hasDrafts: Boolean,
  packs: { type: Array, default: () => [] },
  presets: { type: Array, default: () => [] }
})

defineEmits([
  'generate-plan',
  'generate-outline',
  'generate-blueprint',
  'generate-batches',
  'generate-all',
  'assemble',
  'download-book',
  'open-library',
  'open-preset-import',
  'rebuild-pack'
])
</script>
