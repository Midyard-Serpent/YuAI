<template>
  <div v-if="modelValue" class="fixed inset-0 z-[110] flex items-center justify-center p-4">
    <div class="absolute inset-0 bg-black/60 backdrop-blur-sm" @click="close"></div>
    <div class="relative bg-white rounded-xl shadow-2xl w-full max-w-lg flex flex-col overflow-hidden">
      <div class="px-6 py-4 border-b border-gray-100 bg-gray-50 flex justify-between items-center">
        <h3 class="text-lg font-bold text-gray-900">🧩 导入 SillyTavern 预设 (JSON)</h3>
        <button @click="close" class="text-gray-400 hover:text-red-500 text-2xl leading-none">&times;</button>
      </div>

      <div class="p-6 space-y-4 text-sm">
        <div>
          <label class="block text-xs font-semibold text-gray-700 mb-1">预设别名（可选，默认使用文件名）</label>
          <input v-model="presetName" placeholder="例如：my-novel-preset" class="w-full rounded border border-gray-300 px-3 py-1.5" />
        </div>
        <div>
          <label class="block text-xs font-semibold text-gray-700 mb-1">选择酒馆预设 .json 文件</label>
          <input type="file" accept=".json,application/json" @change="onFilePick" class="w-full text-xs" />
        </div>
        <div v-if="msg" class="text-xs p-3 rounded border" :class="isErr ? 'bg-red-50 text-red-700 border-red-200' : 'bg-green-50 text-green-700 border-green-200'">
          {{ msg }}
        </div>
      </div>

      <div class="px-6 py-4 border-t border-gray-200 bg-gray-50 flex justify-end space-x-3">
        <button @click="close" class="px-4 py-2 text-sm bg-white border border-gray-300 rounded-md hover:bg-gray-50">关闭</button>
        <button @click="doImport" :disabled="busy || !pickedFile" class="px-4 py-2 text-sm bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:opacity-50">
          {{ busy ? '导入中…' : '转换并挂载五阶段骨架' }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref } from 'vue'
import { useApi } from '../composables/useApi'

defineProps({ modelValue: Boolean })
const emit = defineEmits(['update:modelValue', 'imported'])
const { post } = useApi()

const presetName = ref('')
const pickedFile = ref(null)
const busy = ref(false)
const msg = ref('')
const isErr = ref(false)

function onFilePick(e) {
  pickedFile.value = e.target.files?.[0] || null
  msg.value = ''
}

async function doImport() {
  if (!pickedFile.value) return
  busy.value = true
  isErr.value = false
  try {
    const rawPreset = JSON.parse(await pickedFile.value.text())
    const name = presetName.value.trim() || pickedFile.value.name.replace(/\.json$/i, '')
    const res = await post('/presets/import', { rawPreset, name, save: true })
    const r = res.report
    msg.value = `导入成功：ST 模块 ${r.importedBlocksCount} 个，已挂载五阶段骨架（共 ${r.totalBlocksCount} 块），思考步 ${r.thinkingStepsCount} 条，正则 ${r.importedRegexesCount} 条。`
    emit('imported', res)
  } catch (e) {
    isErr.value = true
    msg.value = `导入失败：${e.message}`
  } finally {
    busy.value = false
  }
}

const close = () => emit('update:modelValue', false)
</script>
