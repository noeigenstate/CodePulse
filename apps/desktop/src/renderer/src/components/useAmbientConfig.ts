import { useEffect, useRef, useState } from 'react'
import {
  DEFAULT_AMBIENT,
  normalizeAmbient,
  type AmbientConfig,
  type AmbientSnapshot,
  type YuanbaoConfig,
} from '@codepulse/shared'
import { withDerivedEnabled } from '../lib/yuanbaoRows.js'

export type AmbientPatch = Omit<Partial<AmbientConfig>, 'yuanbao'> & {
  yuanbao?: Partial<YuanbaoConfig>
}

export function mergeAmbientPatches(current: AmbientPatch, next: AmbientPatch): AmbientPatch {
  const merged: AmbientPatch = { ...current, ...next }
  if (current.yuanbao || next.yuanbao) {
    merged.yuanbao = { ...current.yuanbao, ...next.yuanbao }
  }
  return merged
}

export function applyAmbientPatch(base: AmbientConfig, patch: AmbientPatch): AmbientConfig {
  const { yuanbao: yuanbaoPatch, ...topPatch } = patch
  const merged: AmbientConfig = { ...base, ...topPatch }
  if (yuanbaoPatch) {
    merged.yuanbao = withDerivedEnabled({ ...base.yuanbao, ...yuanbaoPatch })
  }
  return merged
}

function hasPendingPatch(patch: AmbientPatch): boolean {
  if (Object.keys(patch).length === 0) return false
  return Object.entries(patch).some(([key, value]) =>
    key === 'yuanbao' ? Boolean(value && Object.keys(value as object).length > 0) : true,
  )
}

/** One source of draft/save state for plugin settings and the standalone workbench. */
export function useAmbientConfig() {
  const [snapshot, setSnapshot] = useState<AmbientSnapshot>()
  const [draft, setDraft] = useState<AmbientConfig>({ ...DEFAULT_AMBIENT })
  const [savedFlash, setSavedFlash] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const [loadError, setLoadError] = useState('')
  const savedConfig = useRef<AmbientConfig>()
  const draftRef = useRef(draft)
  draftRef.current = draft
  const dirtyPatch = useRef<AmbientPatch>({})
  const editSeq = useRef(0)
  const saveTimer = useRef<ReturnType<typeof setTimeout>>()
  const flashTimer = useRef<ReturnType<typeof setTimeout>>()
  useEffect(() => {
    let alive = true,
      received = false
    void window.codepulse
      .getAmbient()
      .then((s) => {
        if (alive && !received) {
          setLoadError('')
          setSnapshot(s)
          // A host that predates a setting (or sends an odd value) must not break the page.
          const incoming = normalizeAmbient(s.config)
          savedConfig.current = incoming
          const next = hasPendingPatch(dirtyPatch.current)
            ? applyAmbientPatch(incoming, dirtyPatch.current)
            : incoming
          draftRef.current = next
          setDraft(next)
        }
      })
      .catch(() => {
        if (alive) setLoadError('本机插件暂不可用，请重新启动统一应用。')
      })
    const stop = window.codepulse.onAmbient((s) => {
      received = true
      if (!alive) return
      setLoadError('')
      setSnapshot(s)
      const incoming = normalizeAmbient(s.config)
      if (JSON.stringify(savedConfig.current) !== JSON.stringify(incoming)) {
        savedConfig.current = incoming
        // Rebase any unsaved local edits onto the latest saved config so concurrent
        // edits in another window (e.g. toggling a switch) are never clobbered.
        const next = hasPendingPatch(dirtyPatch.current)
          ? applyAmbientPatch(incoming, dirtyPatch.current)
          : incoming
        draftRef.current = next
        setDraft(next)
      }
    })
    return () => {
      alive = false
      stop()
      clearTimeout(saveTimer.current)
      clearTimeout(flashTimer.current)
    }
  }, [])

  /**
   * Rules save by themselves. `enabled` and `displayMinutes` belong to the playlist in 控制 and are
   * never taken from the draft: the last saved values go back with every write, merged only with
   * the fields actually edited by this window.
   */
  async function persist() {
    const editVersion = editSeq.current
    const patchToSend = dirtyPatch.current
    const base = savedConfig.current
    const payload = base
      ? applyAmbientPatch(base, patchToSend)
      : applyAmbientPatch(draftRef.current, patchToSend)
    try {
      const state = await window.codepulse.setAmbient(
        base ? { ...payload, enabled: base.enabled, displayMinutes: base.displayMinutes } : payload,
      )
      const incoming = normalizeAmbient(state.config)
      savedConfig.current = incoming
      setSnapshot(state)
      if (editVersion === editSeq.current) {
        dirtyPatch.current = {}
        draftRef.current = incoming
        setDraft(incoming)
      } else {
        const rebased = applyAmbientPatch(incoming, dirtyPatch.current)
        draftRef.current = rebased
        setDraft(rebased)
      }
      setSaveFailed(false)
      setSavedFlash(true)
      clearTimeout(flashTimer.current)
      flashTimer.current = setTimeout(() => setSavedFlash(false), 1800)
    } catch {
      if (editVersion === editSeq.current) dirtyPatch.current = {}
      setSavedFlash(false)
      setSaveFailed(true)
    }
  }
  const editMany = (patch: AmbientPatch, delay = 0) => {
    editSeq.current += 1
    dirtyPatch.current = mergeAmbientPatches(dirtyPatch.current, patch)
    const next = applyAmbientPatch(savedConfig.current ?? draftRef.current, dirtyPatch.current)
    draftRef.current = next
    setDraft(next)
    clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => void persist(), delay)
  }
  const edit = <K extends keyof AmbientConfig>(name: K, value: AmbientConfig[K], delay = 0) =>
    editMany({ [name]: value } as AmbientPatch, delay)
  return {
    snapshot,
    setSnapshot,
    draft,
    draftRef,
    edit,
    editMany,
    savedFlash,
    saveFailed,
    loadError,
  }
}
