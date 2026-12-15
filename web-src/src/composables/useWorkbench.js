import { ref, computed } from 'vue'
import { useSettings } from './useSettings'
import { useApi } from './useApi'

export function useWorkbench() {
  const { settings, syncFromBackendStatus } = useSettings()
  const { isBusy, error, successMsg, get, post, put, streamPost } = useApi()

  const status = ref(null)
  const packs = ref([])
  const presets = ref([])
  const works = ref([])

  const step = ref('') // 'plan' | 'outline' | 'chapters' | 'polish' | ''
  const currentWorkId = ref('')
  const plan = ref(null)
  const outline = ref(null)
  const chaptersData = ref([])
  const chaptersMeta = ref([])
  const chaptersSwipes = ref([])
  const currentChapterIndex = ref(-1)

  const streamingAction = ref('') // 'draft' | 'polish' | ''
  const thoughtChars = ref(0)

  const showAnalysis = ref(false)
  const analysisData = ref(null)

  const planTagsStr = computed({
    get: () => (Array.isArray(plan.value?.tags) ? plan.value.tags.join('、') : ''),
    set: (val) => {
      if (plan.value) {
        plan.value.tags = String(val || '')
          .split(/[、,，\s]+/)
          .filter(Boolean)
      }
    }
  })

  async function refreshStatus() {
    const st = await get('/status')
    status.value = st
    syncFromBackendStatus(st)
    return st
  }

  async function refreshPacks() {
    packs.value = await get('/packs')
    if (packs.value.length && !packs.value.some((p) => p.id === settings.packId)) {
      settings.packId = packs.value[0].id
    }
    return packs.value
  }

  async function refreshPresets() {
    presets.value = await get('/presets')
    if (presets.value.length && !presets.value.some((p) => p.path === settings.presetPath)) {
      settings.presetPath = presets.value[0].path
    }
    return presets.value
  }

  async function refreshWorks() {
    works.value = await get('/works')
    return works.value
  }

  async function bootstrap() {
    await Promise.all([refreshStatus(), refreshPacks(), refreshPresets(), refreshWorks()])
  }

  function applyWorkSnapshot(work) {
    currentWorkId.value = work.meta?.workId || ''
    plan.value = work.plan || null
    outline.value = work.outline || null
    const chCount = Array.isArray(work.outline?.chapters) ? work.outline.chapters.length : 0
    const proseArr = new Array(chCount).fill('')
    const metaArr = new Array(chCount).fill(null)
    const swipeArr = new Array(chCount).fill({ activeIndex: 0, versions: [] })
    for (let i = 0; i < chCount; i++) {
      const ch = work.chapters?.[i]
      if (ch) {
        proseArr[i] = ch.prose || ''
        metaArr[i] = ch.meta || null
        swipeArr[i] = ch.swipes || { activeIndex: 0, versions: [] }
      }
    }
    chaptersData.value = proseArr
    chaptersMeta.value = metaArr
    chaptersSwipes.value = swipeArr
    if (work.meta?.packId) settings.packId = work.meta.packId
    if (work.meta?.presetPath) settings.presetPath = work.meta.presetPath
  }

  async function loadWork(workId) {
    const w = await get(`/works/${encodeURIComponent(workId)}`)
    applyWorkSnapshot(w)
    return w
  }

  async function generatePlan() {
    step.value = 'plan'
    plan.value = null
    outline.value = null
    chaptersData.value = []
    chaptersMeta.value = []
    chaptersSwipes.value = []
    try {
      const meta = await post('/works', {
        packId: settings.packId,
        presetPath: settings.presetPath,
        topic: settings.topic,
        series: settings.series,
        lengthTier: settings.lengthTier
      })
      const res = await post(`/works/${encodeURIComponent(meta.workId)}/plan`, {
        mock: settings.mock,
        topic: settings.topic,
        series: settings.series,
        lengthTier: settings.lengthTier
      })
      await loadWork(meta.workId)
      await refreshWorks()
      successMsg.value = `策划已生成：《${res.plan?.title || meta.workId}》`
    } finally {
      step.value = ''
    }
  }

  async function savePlanOnly() {
    if (!currentWorkId.value || !plan.value) return
    await put(`/works/${encodeURIComponent(currentWorkId.value)}/plan`, { plan: plan.value })
    await refreshWorks()
    successMsg.value = '策划修改已保存'
  }

  async function generateOutline() {
    if (!currentWorkId.value) return
    step.value = 'outline'
    try {
      if (plan.value) {
        await put(`/works/${encodeURIComponent(currentWorkId.value)}/plan`, { plan: plan.value })
      }
      await post(`/works/${encodeURIComponent(currentWorkId.value)}/outline`, {
        mock: settings.mock
      })
      await loadWork(currentWorkId.value)
      await refreshWorks()
      successMsg.value = `分章大纲已生成 (${outline.value?.chapters?.length || 0} 章)`
    } finally {
      step.value = ''
    }
  }

  async function saveOutlineOnly(updatedOutline) {
    if (!currentWorkId.value) return
    const target = updatedOutline || outline.value
    await put(`/works/${encodeURIComponent(currentWorkId.value)}/outline`, { outline: target })
    await loadWork(currentWorkId.value)
    await refreshWorks()
    successMsg.value = '大纲已保存'
  }

  async function runChapterStream(idx, action = 'draft') {
    if (!currentWorkId.value) return
    if (outline.value) {
      await put(`/works/${encodeURIComponent(currentWorkId.value)}/outline`, { outline: outline.value })
    }
    step.value = action === 'polish' ? 'polish' : 'chapters'
    currentChapterIndex.value = idx
    streamingAction.value = action
    thoughtChars.value = 0

    const prevText = chaptersData.value[idx] || ''
    const nextArr = [...chaptersData.value]
    nextArr[idx] = ''
    chaptersData.value = nextArr

    try {
      await streamPost(
        `/works/${encodeURIComponent(currentWorkId.value)}/chapters/${idx}/${action}?stream=1`,
        {
          mock: settings.mock,
          billingMode: settings.billingMode,
          uploadBudget: settings.uploadBudget,
          temperature: Number(settings.temperature)
        },
        {
          onThought: (delta) => {
            thoughtChars.value += String(delta || '').length
          },
          onChunk: (delta) => {
            const arr = [...chaptersData.value]
            arr[idx] = (arr[idx] || '') + delta
            chaptersData.value = arr
          },
          onError: () => {
            if (!chaptersData.value[idx] && prevText) {
              const arr = [...chaptersData.value]
              arr[idx] = prevText
              chaptersData.value = arr
            }
          }
        }
      )
      await loadWork(currentWorkId.value)
      await refreshWorks()
      successMsg.value = `第 ${idx + 1} 章${action === 'polish' ? '润色' : '撰写'}完成`
    } finally {
      step.value = ''
      streamingAction.value = ''
      currentChapterIndex.value = -1
    }
  }

  async function generateSingleChapter(idx) {
    return runChapterStream(idx, 'draft')
  }

  async function polishChapter(idx) {
    return runChapterStream(idx, 'polish')
  }

  async function generateBlueprint() {
    step.value = 'blueprint'
    plan.value = null
    outline.value = null
    chaptersData.value = []
    chaptersMeta.value = []
    chaptersSwipes.value = []
    try {
      const meta = await post('/works', {
        packId: settings.packId,
        presetPath: settings.presetPath,
        topic: settings.topic,
        series: settings.series,
        lengthTier: settings.lengthTier
      })
      const res = await post(`/works/${encodeURIComponent(meta.workId)}/blueprint`, {
        mock: settings.mock,
        topic: settings.topic,
        series: settings.series,
        lengthTier: settings.lengthTier,
        billingMode: settings.billingMode,
        uploadBudget: settings.uploadBudget
      })
      await loadWork(meta.workId)
      await refreshWorks()
      successMsg.value = `全书蓝图已生成：《${res.plan?.title || meta.workId}》（${res.outline?.chapters?.length || 0} 章 / ${res.arcBatches?.length || 1} 幕）`
    } finally {
      step.value = ''
    }
  }

  async function generateAllArcBatches() {
    if (!currentWorkId.value || !outline.value?.chapters?.length) return
    if (outline.value) {
      await put(`/works/${encodeURIComponent(currentWorkId.value)}/outline`, { outline: outline.value })
    }
    const chList = outline.value.chapters
    const batches = []
    let cur = []
    let curChars = 0
    for (let i = 0; i < chList.length; i++) {
      const est = Math.max(800, Number(chList[i]?.targetChars || 2600))
      if (cur.length > 0 && (cur.length >= 4 || curChars + est > 14000)) {
        batches.push(cur)
        cur = []
        curChars = 0
      }
      cur.push(i)
      curChars += est
    }
    if (cur.length > 0) batches.push(cur)

    step.value = 'arc-batch'
    streamingAction.value = 'draft'
    thoughtChars.value = 0
    try {
      for (const batch of batches) {
        currentChapterIndex.value = batch[0]
        await streamPost(
          `/works/${encodeURIComponent(currentWorkId.value)}/arc-batch?stream=1`,
          {
            mock: settings.mock,
            chapterIndices: batch,
            billingMode: settings.billingMode,
            uploadBudget: settings.uploadBudget,
            temperature: Number(settings.temperature)
          },
          {
            onThought: (delta) => {
              thoughtChars.value += String(delta || '').length
            },
            onChapterSaved: async () => {
              await loadWork(currentWorkId.value)
            }
          }
        )
        await loadWork(currentWorkId.value)
        await refreshWorks()
      }
      await assembleBook()
      successMsg.value = `按幕批量连写完成：共 ${batches.length} 次正文请求`
    } finally {
      step.value = ''
      streamingAction.value = ''
      currentChapterIndex.value = -1
    }
  }

  async function generateAllChapters() {
    const total = outline.value?.chapters?.length || 0
    for (let i = 0; i < total; i++) {
      await runChapterStream(i, 'draft')
    }
    if (currentWorkId.value) {
      await assembleBook()
    }
  }

  async function saveChapterProse(idx) {
    if (!currentWorkId.value) return
    await put(`/works/${encodeURIComponent(currentWorkId.value)}/chapters/${idx}`, {
      prose: chaptersData.value[idx] || ''
    })
    await loadWork(currentWorkId.value)
    await refreshWorks()
    successMsg.value = `第 ${idx + 1} 章手动编辑已保存 (已存 Swipe)`
  }

  async function switchSwipe(idx, swipeIndex) {
    if (!currentWorkId.value) return
    await post(`/works/${encodeURIComponent(currentWorkId.value)}/chapters/${idx}/swipe`, {
      swipeIndex: Number(swipeIndex)
    })
    await loadWork(currentWorkId.value)
    await refreshWorks()
  }

  async function assembleBook() {
    if (!currentWorkId.value) return null
    const res = await post(`/works/${encodeURIComponent(currentWorkId.value)}/assemble`, {})
    await refreshWorks()
    successMsg.value = `汇总成书完成：${res.chaptersCompleted} 章 / ${res.totalChars} 字`
    return res
  }

  function downloadBook() {
    if (!currentWorkId.value) return
    window.open(`/api/works/${encodeURIComponent(currentWorkId.value)}/book?download=1&assemble=1`, '_blank')
  }

  async function rebuildPack(packId) {
    const target = packId || settings.packId
    const stats = await post(`/packs/${encodeURIComponent(target)}/build`, {})
    await refreshPacks()
    successMsg.value = `索引重建完成：${stats.works} 篇 / ${stats.scenes} 场景`
    return stats
  }

  function openChapterDiagnostics(idx) {
    const meta = chaptersMeta.value[idx]
    analysisData.value = {
      chapterIndex: idx,
      chapterTitle: outline.value?.chapters?.[idx]?.title || `第 ${idx + 1} 章`,
      targetChars: outline.value?.chapters?.[idx]?.targetChars || 0,
      directorBrief: meta?.directorBrief || '',
      chapterRecord: meta?.chapterRecord || '',
      diagnostics: meta?.diagnostics || null
    }
    showAnalysis.value = true
  }

  function clearActiveWork(msg = '') {
    currentWorkId.value = ''
    plan.value = null
    outline.value = null
    chaptersData.value = []
    chaptersMeta.value = []
    chaptersSwipes.value = []
    currentChapterIndex.value = -1
    streamingAction.value = ''
    thoughtChars.value = 0
    analysisData.value = null
    showAnalysis.value = false
    successMsg.value = msg
  }

  return {
    status,
    packs,
    presets,
    works,
    step,
    currentWorkId,
    plan,
    outline,
    chaptersData,
    chaptersMeta,
    chaptersSwipes,
    currentChapterIndex,
    streamingAction,
    thoughtChars,
    planTagsStr,
    showAnalysis,
    analysisData,
    apiIsBusy: isBusy,
    error,
    successMsg,
    bootstrap,
    refreshStatus,
    refreshPacks,
    refreshPresets,
    refreshWorks,
    loadWork,
    clearActiveWork,
    generatePlan,
    savePlanOnly,
    generateOutline,
    saveOutlineOnly,
    generateBlueprint,
    generateAllArcBatches,
    generateSingleChapter,
    polishChapter,
    generateAllChapters,
    saveChapterProse,
    switchSwipe,
    assembleBook,
    downloadBook,
    rebuildPack,
    openChapterDiagnostics
  }
}
