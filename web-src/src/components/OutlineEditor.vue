<template>
  <div v-if="outline && outline.chapters" class="space-y-5 mb-6 pb-20">
    <div class="flex items-center justify-between sticky top-0 bg-gray-50/90 backdrop-blur z-10 pb-2 mb-4 border-b border-gray-300">
      <h3 class="text-lg font-semibold text-gray-900">
        章节大纲 <span class="text-sm font-normal text-gray-500 ml-2">分章与节拍工作台</span>
      </h3>
      <div class="space-x-2">
        <button
          @click="saveOutline"
          :disabled="isBusy"
          class="text-sm px-3 py-1.5 bg-green-600 text-white rounded hover:bg-green-700 transition-colors shadow-sm disabled:opacity-50"
        >
          保存大纲修改
        </button>
      </div>
    </div>

    <div
      v-for="(ch, idx) in outline.chapters"
      :key="idx"
      :id="'chapter-card-' + idx"
      class="chapter-card bg-white rounded-lg shadow-sm border border-gray-200 p-5 transition-all duration-200 relative backdrop-target"
      :data-temp="ch.mood || ch.temp || 'cold'"
      :class="currentChapterIndex === idx ? 'ring-2 ring-blue-400 shadow-md' : (chaptersData[idx] ? 'border-l-4 border-l-green-500' : '')"
    >
      <div v-if="validationErrors(idx).length > 0" class="mb-3 flex flex-wrap gap-1.5">
        <span
          v-for="err in validationErrors(idx)"
          :key="err"
          class="bg-amber-50 text-amber-700 border border-amber-200 text-xs px-2 py-0.5 rounded-md flex items-center shadow-xs"
        >
          ⚠ {{ err }}
        </span>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2.5 mb-4 border-b border-gray-100 pb-3">
        <h4 class="font-bold text-gray-900 flex-1 min-w-[220px] flex items-center text-lg">
          <span class="mr-2 text-gray-400 select-none shrink-0 w-[4.5rem]">第{{ String(idx + 1).padStart(2, '0') }}章</span>
          <input
            v-model="ch.title"
            class="border-b border-transparent hover:border-gray-300 focus:border-blue-500 focus:outline-none bg-transparent font-bold w-full min-w-[140px] transition-colors"
          />
        </h4>

        <div class="text-xs text-gray-500 flex flex-wrap gap-2 items-center ml-auto">
          <span v-if="currentChapterIndex === idx && isBusy" class="text-blue-600 font-semibold animate-pulse flex items-center shrink-0 whitespace-nowrap">
            {{ streamingAction === 'polish' ? '润色中' : '起草中' }}
            <template v-if="thoughtChars > 0"> (思考 {{ thoughtChars }} 字)</template>
          </span>
          <span v-else-if="chaptersData[idx]" class="text-green-600 font-semibold flex items-center shrink-0 whitespace-nowrap">
            ✓ 已完成
          </span>

          <select
            v-if="chaptersSwipes[idx]?.versions?.length > 1"
            :value="chaptersSwipes[idx].activeIndex"
            @change="$emit('switch-swipe', idx, Number($event.target.value))"
            :disabled="isBusy"
            class="border border-gray-300 rounded px-1.5 py-1 text-xs bg-white"
          >
            <option v-for="(v, vi) in chaptersSwipes[idx].versions" :key="v.id || vi" :value="vi">
              {{ v.id || `v${vi + 1}` }} ({{ (v.prose || '').length }}字)
            </option>
          </select>

          <button
            v-if="!isBusy"
            @click="$emit('generate-chapter', idx)"
            class="text-blue-600 hover:text-blue-800 hover:bg-blue-50 font-medium px-2.5 py-1 rounded transition-colors border border-transparent hover:border-blue-200 whitespace-nowrap"
          >
            {{ chaptersData[idx] ? '重写 (Swipe)' : '流式撰写' }}
          </button>
          <button
            v-if="!isBusy && chaptersData[idx]"
            @click="$emit('polish-chapter', idx)"
            class="text-purple-600 hover:text-purple-800 hover:bg-purple-50 font-medium px-2.5 py-1 rounded transition-colors border border-transparent hover:border-purple-200 whitespace-nowrap"
          >
            局部润色
          </button>
        </div>
      </div>

      <div class="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm text-gray-600 mb-4 bg-gray-50/50 p-3 rounded border border-gray-100">
        <div class="flex items-center min-w-0">
          <span class="font-semibold text-gray-900 w-14 shrink-0 text-right pr-2">场景</span>
          <input v-model="ch.scene" class="border-b border-transparent hover:border-gray-300 focus:border-blue-500 focus:outline-none w-full min-w-0 bg-transparent px-1" />
        </div>
        <div class="flex items-center min-w-0">
          <span class="font-semibold text-gray-900 w-14 shrink-0 text-right pr-2">视角</span>
          <input v-model="ch.pov" class="border-b border-transparent hover:border-gray-300 focus:border-blue-500 focus:outline-none w-full min-w-0 bg-transparent px-1" />
        </div>
        <div class="flex items-center min-w-0">
          <span class="font-semibold text-gray-900 w-14 shrink-0 text-right pr-2">基调</span>
          <input v-model="ch.tone" class="border-b border-transparent hover:border-gray-300 focus:border-blue-500 focus:outline-none w-full min-w-0 bg-transparent px-1" />
        </div>
        <div class="flex items-center min-w-0">
          <span class="font-semibold text-gray-900 w-14 shrink-0 text-right pr-2">氛围</span>
          <select v-if="'mood' in ch || !ch.temp" v-model="ch.mood" class="border-b border-transparent hover:border-gray-300 focus:border-blue-500 focus:outline-none w-full min-w-0 bg-transparent px-1 cursor-pointer">
            <option value="cold">cold (冷 · 铺垫悬疑)</option>
            <option value="warm">warm (温 · 对峙过渡)</option>
            <option value="hot">hot (热 · 动作高潮)</option>
            <option value="dialog">dialog (对话交锋)</option>
          </select>
          <select v-else v-model="ch.temp" class="border-b border-transparent hover:border-gray-300 focus:border-blue-500 focus:outline-none w-full min-w-0 bg-transparent px-1 cursor-pointer">
            <option value="冷">冷</option>
            <option value="温">温</option>
            <option value="热">热</option>
          </select>
        </div>
        <div class="col-span-1 md:col-span-2 flex items-start min-w-0">
          <span class="font-semibold text-gray-900 w-14 shrink-0 mt-1.5 text-right pr-2">报幕</span>
          <textarea
            v-model="ch.opening"
            rows="2"
            placeholder="(可选) 章首画面起点..."
            class="border border-transparent hover:border-gray-300 focus:border-blue-500 focus:outline-none w-full min-w-0 bg-white p-2 rounded-md resize-y shadow-2xs leading-relaxed"
          ></textarea>
        </div>
        <div class="col-span-1 md:col-span-2 flex items-center min-w-0">
          <span class="font-semibold text-gray-900 w-14 shrink-0 text-right pr-2">钩子</span>
          <input
            v-model="ch.hook"
            placeholder="章末台词或动作钩子..."
            class="border-b border-transparent hover:border-gray-300 focus:border-blue-500 focus:outline-none w-full min-w-0 bg-white px-2 py-1 rounded-md shadow-2xs text-purple-700"
          />
        </div>
      </div>

      <!-- 节拍编辑器 -->
      <div class="mb-4">
        <div class="flex justify-between items-center mb-2">
          <span class="text-sm font-semibold text-gray-900">情节节拍 (Beats，点击胶囊切拍型 / Shift+Enter 插拍)</span>
          <button
            @click="addBeat(ch)"
            class="text-xs text-blue-600 hover:text-blue-800 px-2.5 py-1 rounded bg-blue-50 hover:bg-blue-100 transition-colors font-medium border border-blue-200"
          >
            + 添加节拍
          </button>
        </div>
        <div class="space-y-2">
          <div
            v-for="(beat, bidx) in ch.beats"
            :key="bidx"
            class="flex items-start text-sm text-gray-900 group bg-gray-50/70 p-1.5 rounded border border-gray-100 hover:border-gray-300 transition-all"
          >
            <div class="mr-2.5 mt-0.5 shrink-0 flex items-center">
              <span
                class="inline-flex items-center text-xs font-bold px-2 py-0.5 rounded border select-none cursor-pointer transition-colors shadow-2xs"
                :class="{
                  'bg-slate-100 text-slate-700 border-slate-300 hover:bg-slate-200': (typeof beat === 'object' ? beat.type : 'narr') === 'narr',
                  'bg-emerald-50 text-emerald-800 border-emerald-300 hover:bg-emerald-100': typeof beat === 'object' && beat.type === 'dialog',
                  'bg-rose-50 text-rose-800 border-rose-300 hover:bg-rose-100': typeof beat === 'object' && beat.type === 'action',
                  'bg-purple-50 text-purple-800 border-purple-300 hover:bg-purple-100': typeof beat === 'object' && beat.type === 'emotion'
                }"
                @click="typeof beat === 'object' ? cycleBeatType(beat) : updateOldBeat(ch, bidx, beat)"
                title="点击切换：叙事 -> 对话 -> 动作峰 -> 情绪峰"
              >
                <span
                  class="w-1.5 h-1.5 rounded-full mr-1"
                  :class="{
                    'bg-slate-500': (typeof beat === 'object' ? beat.type : 'narr') === 'narr',
                    'bg-emerald-500': typeof beat === 'object' && beat.type === 'dialog',
                    'bg-rose-500': typeof beat === 'object' && beat.type === 'action',
                    'bg-purple-500': typeof beat === 'object' && beat.type === 'emotion'
                  }"
                ></span>
                {{ beatTypeLabels[typeof beat === 'object' ? beat.type : 'narr'] || '叙事' }}
              </span>
            </div>

            <textarea
              v-if="typeof beat === 'object'"
              v-model="beat.t"
              rows="1"
              placeholder="输入本拍推进内容..."
              class="border border-transparent hover:border-gray-200 focus:border-blue-500 focus:bg-white focus:outline-none w-full bg-transparent rounded p-1 resize-none overflow-hidden text-sm leading-relaxed"
              @keydown.enter.shift.exact.prevent="insertBeatAfter(ch, bidx)"
              @keydown.backspace="handleBackspace(ch, bidx, $event)"
            ></textarea>
            <textarea
              v-else
              :value="beat"
              @input="updateOldBeat(ch, bidx, $event.target.value)"
              rows="1"
              class="border border-transparent hover:border-gray-200 focus:border-blue-500 focus:bg-white focus:outline-none w-full bg-transparent rounded p-1 resize-none overflow-hidden text-sm leading-relaxed"
            ></textarea>

            <button
              @click="ch.beats.splice(bidx, 1)"
              class="opacity-0 group-hover:opacity-100 text-gray-400 hover:text-red-500 ml-2 mt-1 transition-opacity p-1 shrink-0"
              title="删除节拍"
            >
              ✕
            </button>
          </div>
        </div>
      </div>

      <!-- 正文与信封区域 -->
      <div v-if="chaptersData[idx] || (currentChapterIndex === idx && isBusy)" class="mt-4 pt-4 border-t border-dashed border-gray-200 space-y-3">
        <details v-if="chaptersMeta[idx]?.directorBrief" class="bg-gray-50 border border-gray-200 rounded-md px-3 py-2 text-xs text-gray-600">
          <summary class="cursor-pointer font-semibold text-gray-700 select-none">导演思考与感知边界 (&lt;director_brief&gt;)</summary>
          <pre class="mt-2 whitespace-pre-wrap font-mono text-[11px] leading-relaxed">{{ chaptersMeta[idx].directorBrief }}</pre>
        </details>

        <div class="flex flex-wrap justify-between items-center gap-2">
          <div class="flex items-center space-x-2">
            <span class="text-xs font-semibold text-gray-500 uppercase tracking-wider">📘 正文</span>
            <span class="text-xs text-gray-500 font-mono bg-gray-100 px-2 py-0.5 rounded-full">
              {{ (chaptersData[idx] || '').length }} 字
            </span>
            <span
              v-if="chaptersMeta[idx]?.diagnostics"
              class="text-xs px-2 py-0.5 rounded-full"
              :class="chaptersMeta[idx].diagnostics.antiSlopTotal > 5 || chaptersMeta[idx].diagnostics.hasMetaLeak ? 'bg-amber-50 text-amber-700 border border-amber-200' : 'bg-green-50 text-green-700 border border-green-200'"
            >
              套话 {{ chaptersMeta[idx].diagnostics.antiSlopTotal }} · 对话 {{ (chaptersMeta[idx].diagnostics.dialogueRatio * 100).toFixed(1) }}%
            </span>
          </div>

          <div class="flex space-x-2 items-center">
            <button
              @click="$emit('save-prose', idx)"
              :disabled="isBusy || !chaptersData[idx]"
              class="text-green-700 hover:text-green-900 bg-green-50 px-2.5 py-1 rounded text-xs border border-green-200 font-medium transition-colors disabled:opacity-40"
            >
              保存手动修改
            </button>
            <button
              v-if="chaptersMeta[idx]?.diagnostics"
              @click="$emit('analyze-chapter', idx)"
              class="text-blue-600 hover:text-blue-800 bg-blue-50 px-2.5 py-1 rounded text-xs border border-blue-200 font-medium transition-colors"
            >
              质量诊断
            </button>
          </div>
        </div>

        <textarea
          v-model="chaptersData[idx]"
          :rows="Math.min(26, Math.max(10, ((chaptersData[idx] || '').match(/\n/g) || []).length + 2))"
          class="preview-pane w-full text-[15px] text-gray-900 bg-gray-50/50 border border-gray-200/80 rounded-xl p-4 focus:outline-none focus:ring-2 focus:ring-blue-400/50 focus:bg-white transition-all font-serif leading-loose tracking-wide resize-y"
        ></textarea>

        <div v-if="chaptersMeta[idx]?.chapterRecord" class="text-xs text-gray-500 bg-gray-50 border border-gray-200 rounded px-3 py-2">
          <strong class="text-gray-700">场记 (&lt;chapter_record&gt;)：</strong>{{ chaptersMeta[idx].chapterRecord }}
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
const props = defineProps({
  outline: Object,
  chaptersData: Array,
  chaptersMeta: { type: Array, default: () => [] },
  chaptersSwipes: { type: Array, default: () => [] },
  currentChapterIndex: Number,
  streamingAction: { type: String, default: '' },
  thoughtChars: { type: Number, default: 0 },
  isBusy: Boolean
})

const emit = defineEmits([
  'generate-chapter',
  'polish-chapter',
  'save-prose',
  'switch-swipe',
  'save-outline',
  'analyze-chapter'
])

const beatTypeLabels = {
  narr: '叙事',
  dialog: '对话',
  action: '动作峰',
  emotion: '情绪峰'
}

const cycleBeatType = (beat) => {
  const types = ['narr', 'dialog', 'action', 'emotion']
  const curIdx = types.indexOf(beat.type || 'narr')
  beat.type = types[(curIdx + 1) % types.length]
}

const addBeat = (ch) => {
  if (!ch.beats) ch.beats = []
  const nextType = ch.beats.length === 1 ? 'dialog' : 'narr'
  ch.beats.push({ t: '', type: nextType })
}

const insertBeatAfter = (ch, idx) => {
  if (!ch.beats) ch.beats = []
  const insertType = idx === 0 ? 'dialog' : 'narr'
  ch.beats.splice(idx + 1, 0, { t: '', type: insertType })
}

const handleBackspace = (ch, idx, e) => {
  const b = ch.beats[idx]
  const text = typeof b === 'object' ? b.t : b
  if ((!text || text.trim() === '') && ch.beats.length > 1) {
    e.preventDefault()
    ch.beats.splice(idx, 1)
  }
}

const updateOldBeat = (ch, idx, val) => {
  const defaultType = idx === 1 ? 'dialog' : 'narr'
  ch.beats[idx] = { t: val, type: defaultType }
}

const validationErrors = (idx) => {
  const errs = []
  const ch = props.outline.chapters[idx]
  if (!ch) return errs

  if (idx > 0) {
    const prevCh = props.outline.chapters[idx - 1]
    const curMood = ch.mood || ch.temp
    const prevMood = prevCh && (prevCh.mood || prevCh.temp)
    if (prevMood && curMood && prevMood === curMood) {
      errs.push('与上章氛围相同（建议错落交替）')
    }
  }
  if (!ch.hook || !ch.hook.trim()) {
    errs.push('缺章末钩子 (hook)')
  }
  return errs
}

const saveOutline = () => emit('save-outline', props.outline)
</script>
