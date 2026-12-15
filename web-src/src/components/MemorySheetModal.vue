<template>
  <div v-if="modelValue" class="fixed inset-0 z-[120] flex items-center justify-center p-4 sm:p-6">
    <div class="absolute inset-0 bg-black/60 backdrop-blur-sm" @click="close"></div>
    <div class="relative bg-white rounded-xl shadow-2xl w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden">
      <div class="px-6 py-4 border-b border-gray-100 bg-gray-50 flex justify-between items-center shrink-0">
        <div>
          <h3 class="text-lg font-bold text-gray-900 flex items-center">
            <span class="mr-2">🧠</span> 结构化章节记忆账本 (Memory)
          </h3>
          <p class="text-xs text-gray-500 mt-0.5">每章自动同步更新并保存检查点；勾选「锁定」的条目不会被后续章节自动提炼覆盖。</p>
        </div>
        <button @click="close" class="text-gray-400 hover:text-red-500 text-2xl leading-none">&times;</button>
      </div>

      <div v-if="loading" class="text-center py-10 text-gray-500 text-sm">加载记忆账本…</div>

      <div v-else class="flex flex-col flex-1 overflow-hidden">
        <div class="bg-gray-100 border-b border-gray-200 px-4 flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div class="flex space-x-1 overflow-x-auto">
            <button
              v-for="t in tabDefs"
              :key="t.key"
              @click="activeTab = t.key"
              class="px-3.5 py-2 text-xs sm:text-sm font-medium border-b-2 whitespace-nowrap transition-colors"
              :class="activeTab === t.key ? 'border-blue-500 text-blue-700 bg-white' : 'border-transparent text-gray-600 hover:bg-gray-200'"
            >
              {{ t.label }}
              <span class="text-[10px] text-gray-400 ml-1">{{ t.key === 'worldAnchor' ? '单态' : (mem[t.key]?.length || 0) }}</span>
            </button>
          </div>

          <div class="flex items-center gap-2 py-1.5 text-xs">
            <span class="text-gray-500">回滚至第</span>
            <input v-model.number="rollbackChapterIdx" type="number" min="0" class="w-14 border border-gray-300 rounded px-2 py-1 text-xs" />
            <span class="text-gray-500">章前检查点</span>
            <button @click="doRollback" :disabled="saving || !workId" class="px-2.5 py-1 bg-amber-50 text-amber-700 border border-amber-200 rounded hover:bg-amber-100">
              回滚记忆
            </button>
          </div>
        </div>

        <div class="flex-1 overflow-y-auto p-4 bg-gray-50">
          <!-- 时空锚点 -->
          <div v-if="activeTab === 'worldAnchor'" class="bg-white rounded-lg border border-gray-200 p-4 space-y-3 text-sm">
            <div>
              <label class="block text-xs font-semibold text-gray-600 mb-1">日期 (Date)</label>
              <input v-model="mem.worldAnchor.date" class="w-full border border-gray-300 rounded px-3 py-1.5" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-gray-600 mb-1">时间 (Time)</label>
              <input v-model="mem.worldAnchor.time" class="w-full border border-gray-300 rounded px-3 py-1.5" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-gray-600 mb-1">当前地点 (Location)</label>
              <input v-model="mem.worldAnchor.location" class="w-full border border-gray-300 rounded px-3 py-1.5" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-gray-600 mb-1">在场角色（顿号或逗号分隔）</label>
              <input v-model="activeCastStr" class="w-full border border-gray-300 rounded px-3 py-1.5" />
            </div>
          </div>

          <!-- 通用数组表 -->
          <div v-else>
            <div class="bg-white rounded-lg border border-gray-200 overflow-x-auto">
              <table class="w-full text-sm border-collapse">
                <thead>
                  <tr class="bg-gray-50">
                    <th class="px-3 py-2 text-left text-xs font-semibold text-gray-500 border-b border-gray-200 w-10">#</th>
                    <th v-if="currentDef.lockable" class="px-2 py-2 text-center text-xs font-semibold text-gray-500 border-b border-gray-200 w-12">锁定</th>
                    <th v-for="col in currentDef.cols" :key="col.k" class="px-3 py-2 text-left text-xs font-semibold text-gray-700 border-b border-gray-200 min-w-[120px]">
                      {{ col.label }}
                    </th>
                    <th class="px-2 py-2 w-10 border-b border-gray-200"></th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(row, ri) in mem[activeTab]" :key="ri" class="group hover:bg-blue-50/40">
                    <td class="px-3 py-1.5 text-xs text-gray-400 border-b border-gray-100">{{ ri + 1 }}</td>
                    <td v-if="currentDef.lockable" class="px-2 py-1.5 border-b border-gray-100 text-center">
                      <input type="checkbox" v-model="row.locked" class="h-4 w-4 cursor-pointer" title="锁定后不被自动提炼覆盖" />
                    </td>
                    <td v-for="col in currentDef.cols" :key="col.k" class="px-2 py-1 border-b border-gray-100">
                      <select v-if="col.options" v-model="row[col.k]" class="w-full text-xs border border-gray-200 rounded px-1.5 py-1">
                        <option v-for="opt in col.options" :key="opt" :value="opt">{{ opt }}</option>
                      </select>
                      <input
                        v-else-if="col.type === 'number'"
                        v-model.number="row[col.k]"
                        type="number"
                        class="w-full text-sm border border-transparent hover:border-gray-200 focus:border-blue-400 focus:outline-none bg-transparent rounded px-1.5 py-1"
                      />
                      <input
                        v-else
                        v-model="row[col.k]"
                        type="text"
                        class="w-full text-sm border border-transparent hover:border-gray-200 focus:border-blue-400 focus:outline-none bg-transparent rounded px-1.5 py-1"
                      />
                    </td>
                    <td class="px-2 py-1 border-b border-gray-100 text-right">
                      <button @click="mem[activeTab].splice(ri, 1)" class="text-gray-300 hover:text-red-500 opacity-0 group-hover:opacity-100 p-1" title="删除行">✕</button>
                    </td>
                  </tr>
                  <tr v-if="!mem[activeTab]?.length">
                    <td :colspan="currentDef.cols.length + 3" class="px-3 py-4 text-center text-xs text-gray-400 italic">（空表）</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div class="flex justify-end mt-3">
              <button @click="addRow" class="text-xs text-blue-600 hover:text-blue-800 bg-blue-50 border border-blue-200 px-3 py-1 rounded-md">+ 添加一行</button>
            </div>
          </div>
        </div>
      </div>

      <div class="px-6 py-4 border-t border-gray-200 bg-gray-50 flex justify-between items-center shrink-0">
        <div class="text-sm" :class="saveMsg.includes('失败') ? 'text-red-600' : 'text-green-600'">{{ saveMsg }}</div>
        <div class="flex space-x-3">
          <button @click="close" class="px-4 py-2 text-sm bg-white border border-gray-300 rounded-md hover:bg-gray-50">取消</button>
          <button @click="save" :disabled="saving || !workId" class="px-5 py-2 text-sm bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:opacity-50 shadow-sm">
            保存记忆账本
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch } from 'vue'
import { useApi } from '../composables/useApi'

const props = defineProps({
  modelValue: Boolean,
  workId: String
})
const emit = defineEmits(['update:modelValue'])
const { get, post, put } = useApi()

const emptyMem = () => ({
  version: 1,
  worldAnchor: { date: '', time: '', location: '', activeCast: [] },
  characters: [],
  relationships: [],
  openThreads: [],
  items: [],
  chronicle: []
})

const mem = ref(emptyMem())
const activeTab = ref('characters')
const rollbackChapterIdx = ref(0)
const loading = ref(false)
const saving = ref(false)
const saveMsg = ref('')

const tabDefs = [
  { key: 'worldAnchor', label: '时空锚点', lockable: false, cols: [] },
  {
    key: 'characters',
    label: '角色状态',
    lockable: true,
    cols: [
      { k: 'name', label: '角色名' },
      { k: 'physical', label: '外貌体征' },
      { k: 'personality', label: '性格底色' },
      { k: 'status', label: '当前状态' }
    ]
  },
  {
    key: 'relationships',
    label: '关系态势',
    lockable: true,
    cols: [
      { k: 'from', label: '主体' },
      { k: 'to', label: '客体' },
      { k: 'relation', label: '关系定位' },
      { k: 'attitude', label: '态度变化' }
    ]
  },
  {
    key: 'openThreads',
    label: '未决伏笔',
    lockable: true,
    cols: [
      { k: 'id', label: 'ID' },
      { k: 'summary', label: '伏笔描述' },
      { k: 'status', label: '状态', options: ['open', 'resolved'] }
    ]
  },
  {
    key: 'items',
    label: '关键物品',
    lockable: true,
    cols: [
      { k: 'name', label: '物品名' },
      { k: 'owner', label: '归属' },
      { k: 'location', label: '当前位置' },
      { k: 'note', label: '备注' }
    ]
  },
  {
    key: 'chronicle',
    label: '大事记',
    lockable: false,
    cols: [
      { k: 'chapter', label: '章号', type: 'number' },
      { k: 'event', label: '关键事件摘要' }
    ]
  }
]

const currentDef = computed(() => tabDefs.find((t) => t.key === activeTab.value) || tabDefs[1])

const activeCastStr = computed({
  get: () => (Array.isArray(mem.value.worldAnchor?.activeCast) ? mem.value.worldAnchor.activeCast.join('、') : ''),
  set: (v) => {
    mem.value.worldAnchor.activeCast = String(v || '').split(/[、,，\s]+/).filter(Boolean)
  }
})

async function load() {
  if (!props.workId) {
    mem.value = emptyMem()
    return
  }
  loading.value = true
  saveMsg.value = ''
  try {
    const data = await get(`/works/${encodeURIComponent(props.workId)}/memory`)
    mem.value = { ...emptyMem(), ...(data || {}), worldAnchor: { ...emptyMem().worldAnchor, ...(data?.worldAnchor || {}) } }
  } catch (e) {
    saveMsg.value = `加载失败: ${e.message}`
  } finally {
    loading.value = false
  }
}

watch(() => props.modelValue, (v) => { if (v) load() })

function addRow() {
  const def = currentDef.value
  const row = def.lockable ? { locked: false } : {}
  for (const c of def.cols) {
    row[c.k] = c.options ? c.options[0] : (c.type === 'number' ? 1 : '')
  }
  mem.value[activeTab.value].push(row)
}

async function doRollback() {
  if (!props.workId) return
  saving.value = true
  try {
    const next = await post(`/works/${encodeURIComponent(props.workId)}/memory/rollback`, {
      chapterIndex: Number(rollbackChapterIdx.value || 0)
    })
    mem.value = { ...emptyMem(), ...(next || {}), worldAnchor: { ...emptyMem().worldAnchor, ...(next?.worldAnchor || {}) } }
    saveMsg.value = `已回滚至第 ${rollbackChapterIdx.value} 章前检查点`
  } catch (e) {
    saveMsg.value = `回滚失败: ${e.message}`
  } finally {
    saving.value = false
  }
}

async function save() {
  if (!props.workId) return
  saving.value = true
  saveMsg.value = '保存中…'
  try {
    await put(`/works/${encodeURIComponent(props.workId)}/memory`, { memory: mem.value })
    saveMsg.value = '记忆已保存'
    setTimeout(close, 500)
  } catch (e) {
    saveMsg.value = `保存失败: ${e.message}`
  } finally {
    saving.value = false
  }
}

const close = () => emit('update:modelValue', false)
</script>
