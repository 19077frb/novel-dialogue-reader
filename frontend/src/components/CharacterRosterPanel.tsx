import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { CollapsibleBlock } from './CollapsibleBlock'
import { ListPagination, useListPagination } from './ListPagination'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import {
  analyzeCharacterRoster,
  characterKeys,
  confirmCharacterRoster,
  fetchBookCharacters,
  fetchCharacterRoster,
  type AnalyzeRosterInput,
} from '../api/characters'
import { fetchJob } from '../api/books'
import { OperationTimer } from './OperationTimer'
import { ReadErrorNotice } from './ReadErrorNotice'
import { ProposalDiagnostics } from './ProposalDiagnostics'
import { JOB_STATE_LABELS } from './JobPanel'
import { getProcessingPreferences, rosterRepairOptions } from '../processing/preferences'
import { readJournal, writeJournal, removeJournal } from '../processing/journal'
import { outputRejected, TERMINAL_JOB_STATES } from '../processing/jobCompletion'
import { freshIdempotencyKey, fetchRecentJobs } from '../api/jobs'
import { announceJob, announceSubmissionFailure } from '../processing/taskActivity'
import type {
  JobDetailOut,
  InferenceOptions,
  RosterCharacterCandidate,
  RosterConfirmCandidateIn,
} from '../api/types'
import './characterRoster.css'

interface CharacterRosterPanelProps {
  /** 在分步流程中的步骤编号（可选，仅用于展示）。 */
  step?: number
  bookId: string
  bookVersionId: string | null | undefined
  chapterId: string | null
  profileId: string
  inferenceOptions?: InferenceOptions
  disabled?: boolean
  skipReason?: string | null
  onConfirmedChange: (confirmed: boolean) => void
}

interface DraftCandidate {
  temp_ref: string
  accepted: boolean
  character_id: string | null
  canonical_name: string
  aliasesText: string
  description: string
  evidence_refs: string[]
  pov_candidate: boolean
}

interface RosterDraftJournal {
  version: number
  source?: string
  drafts: DraftCandidate[]
  pov: string | null
}

function draftFromCandidate(item: RosterCharacterCandidate): DraftCandidate {
  return {
    temp_ref: item.temp_ref,
    accepted: true,
    character_id: item.character_id ?? null,
    canonical_name: item.canonical_name ?? '',
    aliasesText: (item.aliases ?? []).join('、'),
    description: item.description,
    evidence_refs: item.evidence_refs ?? [],
    pov_candidate: item.pov_candidate,
  }
}

export function CharacterRosterPanel({
  step,
  bookId,
  bookVersionId,
  chapterId,
  profileId,
  inferenceOptions,
  disabled = false,
  skipReason = null,
  onConfirmedChange,
}: CharacterRosterPanelProps) {
  const queryClient = useQueryClient()
  const [drafts, setDrafts] = useState<DraftCandidate[]>([])
  const [povTempRef, setPovTempRef] = useState<string | null>(null)
  const [rosterJobId, setRosterJobId] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [draftBasis, setDraftBasis] = useState<{ key: string; source: string; version: number } | null>(null)
  const draftKey = `roster-draft:${bookId}:${bookVersionId}:${chapterId}`

  const rosterKey = useMemo(
    () => characterKeys.roster(bookId, bookVersionId, chapterId),
    [bookId, bookVersionId, chapterId],
  )
  const roster = useQuery({
    queryKey: rosterKey,
    queryFn: ({ signal }) =>
      fetchCharacterRoster(bookId, chapterId as string, bookVersionId, signal),
    enabled: Boolean(chapterId),
  })
  const rosterSource = useMemo(() => roster.data ? JSON.stringify(roster.data) : null, [roster.data])
  const draftCurrent = Boolean(roster.data && draftBasis?.key === draftKey && draftBasis.source === rosterSource)
  const [rosterOpen, setRosterOpen] = useState(true)
  const pagination = useListPagination(drafts.length, 5, rosterSource ?? draftKey)
  const lastNameInput = useRef<HTMLInputElement>(null)
  const adding = useRef(false)
  useLayoutEffect(() => {
    if (!adding.current) return
    adding.current = false
    lastNameInput.current?.focus()
  }, [drafts])

  const characters = useQuery({
    queryKey: characterKeys.book(bookId, bookVersionId),
    queryFn: ({ signal }) => fetchBookCharacters(bookId, bookVersionId, signal),
    enabled: Boolean(chapterId),
  })
  const recent = useQuery({
    queryKey: ['recent-roster-job', bookId, bookVersionId, chapterId],
    queryFn: ({ signal }) => fetchRecentJobs({ bookId, versionId: bookVersionId ?? undefined,
      chapterId: chapterId!, kind: 'CHARACTER_ROSTER', limit: 1 }, signal),
    enabled: Boolean(chapterId),
  })
  useEffect(() => { setRosterJobId(recent.data?.[0]?.id ?? null) }, [chapterId, recent.data])
  const job = useQuery({
    queryKey: characterKeys.rosterJob(rosterJobId),
    queryFn: ({ signal }) => fetchJob(rosterJobId as string, signal),
    enabled: Boolean(rosterJobId),
    refetchInterval: (query) => {
      const data = query.state.data as JobDetailOut | undefined
      return !data || TERMINAL_JOB_STATES.has(data.state) ? false : 1500
    },
  })

  useEffect(() => {
    if (!roster.data || !rosterSource) return
    const saved = readJournal<RosterDraftJournal>(draftKey)
    const next = (roster.data.candidates ?? []).map(draftFromCandidate)
    const restore = roster.data.status !== 'CONFIRMED' && saved?.version === roster.data.version
      && (saved.source === rosterSource
        || (saved.source === undefined && (saved.drafts.length > 0 || next.length === 0)))
    setDrafts(restore ? saved!.drafts : next)
    setRosterOpen(true)
    const suggested = (roster.data.candidates ?? []).find((item) => item.pov_candidate)
    setPovTempRef(restore ? saved!.pov : suggested?.temp_ref ?? null)
    setDraftBasis({ key: draftKey, source: rosterSource, version: roster.data.version })
    setMessage(null)
    setError(null)
  }, [roster.data, rosterSource, draftKey])

  useEffect(() => {
    if (draftCurrent && draftBasis && roster.data?.status !== 'CONFIRMED') {
      writeJournal(draftKey, { version: draftBasis.version, source: draftBasis.source, drafts, pov: povTempRef })
    }
  }, [draftKey, draftBasis, draftCurrent, drafts, povTempRef, roster.data])

  useEffect(() => {
    onConfirmedChange(roster.data?.status === 'CONFIRMED')
  }, [onConfirmedChange, roster.data?.status])

  useEffect(() => {
    if (!rosterJobId || !job.data || !TERMINAL_JOB_STATES.has(job.data.state)) return
    void queryClient.invalidateQueries({ queryKey: rosterKey })
    if (job.data.progress?.skipped_reason === 'no_text') {
      void queryClient.invalidateQueries({ queryKey: ['chapters', bookId] })
    }
  }, [bookId, job.data, queryClient, rosterJobId, rosterKey])

  const analyze = useMutation({
    mutationFn: (input: AnalyzeRosterInput) => {
      if (skipReason) throw new Error(skipReason)
      return analyzeCharacterRoster(bookId, chapterId as string, input)
    },
    onSuccess: (detail) => {
      announceJob(detail.id, chapterId)
      setRosterJobId(detail.id)
      setError(null)
      setMessage(null)
    },
    onError: (err: unknown) => {
      announceSubmissionFailure('CHARACTER_ROSTER', chapterId, bookId)
      setError(err instanceof Error ? err.message : '人物分析任务创建失败')
      void recent.refetch()
    },
  })

  const confirm = useMutation({
    mutationFn: () => {
      if (!draftCurrent || !draftBasis) throw new Error('人物名单正在更新，请等待读取完成后再确认。')
      const candidates: RosterConfirmCandidateIn[] = accepted.map((item) => ({
        temp_ref: item.temp_ref,
        accepted: true,
        character_id: item.character_id ?? null,
        canonical_name: item.canonical_name || null,
        aliases: item.aliasesText
          .split(/[、，]/)
          .map((value) => value.trim())
          .filter(Boolean),
        description: item.description,
      }))
      return confirmCharacterRoster(bookId, chapterId as string, {
        bookVersionId,
        candidates,
        povTempRef,
        expectedVersion: draftBasis.version,
      })
    },
    onSuccess: () => {
      removeJournal(draftKey)
      void queryClient.invalidateQueries({ queryKey: ['window-preview', bookId] })
      setMessage('人物与本章主人公已确认，可以开始对白归属。')
      setError(null)
      void queryClient.invalidateQueries({ queryKey: rosterKey })
      void queryClient.invalidateQueries({
        queryKey: characterKeys.book(bookId, bookVersionId),
      })
    },
    onError: (err: unknown) =>
      setError(err instanceof Error ? err.message : '人物确认失败'),
  })

  const accepted = drafts.filter(item => item.accepted)
  const protagonist = accepted.find(item => item.temp_ref === povTempRef)
  const textlessCompleted = roster.data?.status === 'CONFIRMED'
    && !roster.data.pov_character_id && (roster.data.confirmed_characters ?? []).length === 0
    && (roster.data.candidates ?? []).length === 0
  const rosterBlocker = draftCurrent ? null
    : roster.isError ? '人物名单读取失败，请先重新读取。' : '正在读取人物名单，请稍候。'
  const activeJob = job.data && !TERMINAL_JOB_STATES.has(job.data.state) ? job.data : null
  const analyzeBlocker = activeJob ? `本章人物分析${JOB_STATE_LABELS[activeJob.state] ?? activeJob.state}，请等待完成或先停止任务。`
    : disabled ? '本书处理任务正在运行，请等待结束或先停止任务。'
    : skipReason ? skipReason
    : analyze.isPending ? '正在创建人物分析任务，请等待提交完成。'
    : textlessCompleted ? '本章没有正文文字，已直接标为完成。'
    : recent.isPending ? '正在读取已有的人物任务，读取完成后再分析。'
    : recent.isError ? '已有任务读取失败，请先点击“重新读取任务”。'
    : !profileId ? '使用模型分析前，请在“处理配置”选择模型。仍可手动添加人物。' : null
  const confirmBlocker = confirm.isPending ? '正在保存人物名单，请等待保存完成。'
    : rosterBlocker ? rosterBlocker
    : textlessCompleted && !drafts.length ? analyzeBlocker
    : !drafts.length ? '请先手动添加人物或分析本章人物。'
    : !accepted.length ? '请至少为一人勾选“确认本章出现”。'
    : accepted.some(item => !item.character_id && !item.canonical_name.trim()) ? '请为已勾选的人物填写姓名，或选择已有全书人物。'
    : !povTempRef || !protagonist ? '请在已勾选的人物中选择“本章第一视角主人公”。' : null

  const updateDraft = (tempRef: string, patch: Partial<DraftCandidate>) => {
    setDrafts((current) =>
      current.map((item) => (item.temp_ref === tempRef ? { ...item, ...patch } : item)),
    )
  }

  const addDraft = () => {
    adding.current = true
    setRosterOpen(true)
    pagination.setPage(Math.floor(drafts.length / pagination.pageSize))
    setDrafts((current) => [
      ...current,
      {
        temp_ref: `user-${Date.now().toString(36)}`,
        accepted: true,
        character_id: null,
        canonical_name: '',
        aliasesText: '',
        description: '',
        evidence_refs: [],
        pov_candidate: false,
      },
    ])
  }

  if (!chapterId) {
    return (
      <section className="card" data-testid="character-roster-panel">
        <div className="ndr-step-heading">
          {typeof step === 'number' && (
            <span className="ndr-step-badge" aria-hidden="true">
              {step}
            </span>
          )}
          <div>
            <h3>本章人物确认</h3>
            <p className="hint" data-testid="roster-no-chapter">
              整本或自定义范围可直接处理对白。要确认本章人物，请先选择具体章节。
            </p>
          </div>
        </div>
      </section>
    )
  }

  return (
    <section className="card ndr-roster" data-testid="character-roster-panel">
      <div className="ndr-preview-viewbar ndr-step-heading">
        {typeof step === 'number' && (
          <span className="ndr-step-badge" aria-hidden="true">
            {step}
          </span>
        )}
        <div>
          <h3>本章人物确认</h3>
          <p className="hint">
            可手动填写，也可用模型分析。模型分析可能计费，新名单会替换未确认的编辑。
          </p>
        </div>
        <div className="ndr-form-actions">
          <button type="button" onClick={addDraft} data-testid="roster-add-character"
            disabled={Boolean(rosterBlocker)} title={rosterBlocker ?? undefined}>
            手动添加人物
          </button>
          <button
            type="button"
            onClick={() => {
              if (!profileId) {
                setError('请先选择模型配置。')
                return
              }
              analyze.mutate({
                ...rosterRepairOptions(getProcessingPreferences()),
                maxInputTokens: getProcessingPreferences().tokenLimit,
                inferenceOptions,
                bookVersionId,
                profileId,
                idempotencyKey: freshIdempotencyKey(
                  `roster:${bookId}:${chapterId}`,
                  JSON.stringify({ bookVersionId, profileId, chapterId }),
                ),
              })
            }}
            disabled={Boolean(analyzeBlocker)}
            data-testid="roster-analyze"
            title={analyzeBlocker ?? undefined}
          >
            分析本章人物
          </button>
        </div>
      </div>

      {analyzeBlocker && <p className="hint" role="status">{analyzeBlocker}</p>}

      {roster.isPending && (
        <p className="hint" data-testid="roster-loading">
          正在读取人物名单…
        </p>
      )}
      {roster.isError && <ReadErrorNotice label="人物名单读取失败" query={roster} />}
      {recent.isError && <p role="alert" className="status-error">人物任务读取失败：{recent.error.message} <button onClick={() => void recent.refetch()}>重新读取任务</button></p>}
      {error && (
        <p className="status-error" data-testid="roster-error">
          {error}
        </p>
      )}
      {message && (
        <p className="hint" data-testid="roster-message">
          {message}
        </p>
      )}
      {rosterJobId && job.isPending && <p className="hint" role="status">正在读取人物分析进度…</p>}
      {rosterJobId && job.data && <OperationTimer startedAt={Date.parse(job.data.created_at)}
        finishedAt={TERMINAL_JOB_STATES.has(job.data.state) ? Date.parse(job.data.updated_at) : null} />}
      {rosterJobId && job.isError && <ReadErrorNotice label="人物任务读取失败" query={job} />}
      {job.data?.state === 'COMPLETED' && job.data.range?.chapter_id === chapterId && (
        <ProposalDiagnostics value={job.data.progress?.proposal_diagnostics} />
      )}
      {rosterJobId && job.data?.state === 'FAILED' && (
        <p className="status-error">人物分析失败：{job.data.last_error ?? '未知错误'}</p>
      )}
      {rosterJobId && job.data && outputRejected(job.data) && (
        <p className="hint" role="status">{job.data.last_error}</p>
      )}

      {roster.data?.status === 'CONFIRMED' && !textlessCompleted && (
        <p className="hint" data-testid="roster-confirmed">
          已确认本章主人公；如需修改，请重新确认。
        </p>
      )}

      {drafts.length > 0 && (
        <CollapsibleBlock title="本章人物名单" open={rosterOpen} onOpenChange={setRosterOpen}
          summary={`已选 ${accepted.length} / ${drafts.length} 人 · 主人公 ${protagonist ? protagonist.canonical_name || '待填写姓名' : '未选择'}`}>
          <div data-testid="roster-candidates">
            <div className="ndr-character-list">
              {drafts.map((item, index) => (
                <article key={item.temp_ref} className="ndr-character-card" hidden={!pagination.isVisible(index)}>
                  <div className="ndr-roster-flags">
                    <label className="ndr-radio-row">
                      <input
                        type="checkbox"
                        checked={item.accepted}
                        onChange={(event) =>
                          updateDraft(item.temp_ref, { accepted: event.target.checked })
                        }
                      />
                      <span>确认本章出现</span>
                    </label>
                    <label className="ndr-radio-row">
                      <input
                        type="radio"
                        name={`pov-${chapterId}`}
                        checked={povTempRef === item.temp_ref}
                        onChange={() => setPovTempRef(item.temp_ref)}
                        disabled={!item.accepted}
                        title={!item.accepted ? '请先勾选该人物“确认本章出现”，再设为主人公。' : undefined}
                      />
                      <span>本章第一视角主人公</span>
                    </label>
                  </div>
                  <div className="ndr-roster-names">
                    <label>
                      姓名
                      <input
                        ref={index === drafts.length - 1 ? lastNameInput : undefined}
                        value={item.canonical_name}
                        onChange={(event) =>
                          updateDraft(item.temp_ref, { canonical_name: event.target.value })
                        }
                        data-testid={`roster-name-${item.temp_ref}`}
                      />
                    </label>
                    <label>
                      别名（用、分隔）
                      <input
                        value={item.aliasesText}
                        onChange={(event) =>
                          updateDraft(item.temp_ref, { aliasesText: event.target.value })
                        }
                      />
                    </label>
                  </div>
                  <label>
                    说明
                    <textarea
                      value={item.description}
                      onChange={(event) =>
                        updateDraft(item.temp_ref, { description: event.target.value })
                      }
                      rows={2}
                    />
                  </label>
                  <label>
                    合并到全书人物
                    <select
                      value={item.character_id ?? ''}
                      onChange={(event) => {
                        const character = (characters.data ?? []).find(
                          (candidate) => candidate.character_id === event.target.value,
                        )
                        updateDraft(item.temp_ref, {
                          character_id: event.target.value || null,
                          canonical_name: character ? character.name : item.canonical_name,
                          aliasesText: character ? (character.aliases ?? []).join('、') : item.aliasesText,
                        })
                      }}
                    >
                      <option value="">（新建 / 保持本章人物）</option>
                      {(characters.data ?? []).map((character) => (
                        <option key={character.character_id} value={character.character_id}>
                          {character.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {item.evidence_refs.length > 0 && (
                    <p className="hint">证据：{item.evidence_refs.join('、')}</p>
                  )}
                </article>
              ))}
            </div>
          </div>
          <ListPagination pagination={pagination} label="本章人物" />
        </CollapsibleBlock>
      )}

      <div className="ndr-form-actions">
        <button
          type="button"
          className="ndr-primary"
          onClick={() => confirm.mutate()}
          disabled={Boolean(confirmBlocker)}
          data-testid="roster-confirm"
          title={confirmBlocker ?? undefined}
        >
          确认人物与主人公
        </button>
        {confirmBlocker && draftCurrent && confirmBlocker !== analyzeBlocker && <p className="hint" role="status">{confirmBlocker}</p>}
      </div>
    </section>
  )
}
