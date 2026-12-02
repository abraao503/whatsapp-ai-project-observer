import type { PoolClient } from 'pg';
import { config } from '../config.js';
import { inTransaction, pool, recordError } from '../db/index.js';
import type { Interpretation, ObserverContext } from './interpreter.js';
import { interpret } from './interpreter.js';
import { transcribeAudio } from './transcription.js';
import { allocateVideoFrameCounts, prepareVideo, type PreparedVideo } from './video.js';
import type { NormalizedMessage } from './whatsapp.js';
import { downloadWhatsappMedia, MediaUnavailableError } from './whatsapp-media.js';

interface BatchRow {
  id: number;
  conversation_id: number;
  provider: string;
  instance: string;
  remote_jid: string;
  memory_summary: string;
  decisions: Array<{ projectId: number; text: string; messageIds: string[] }>;
}

interface StoredMessage extends NormalizedMessage {
  id: number;
  transcript: string | null;
  transcriptStatus: string;
}

interface PreparedBatchVideo {
  messageId: number;
  prepared: PreparedVideo;
}

interface ExistingDemand {
  id: number;
  version: number;
  projectId: number;
  title: string;
  summary: string;
  type: string;
  status: string;
  requirements: string[];
  openQuestions: string[];
  demandContext: string;
  linearIssueId: string | null;
  linearIssueIdentifier: string | null;
  linearStateType: string | null;
  originConversationId: number | null;
  origin: 'this_conversation' | 'other_conversation';
  createdAt: string;
  updatedAt: string;
  evidenceExcerpts: Array<{ sentAt: string; sender: string; text: string }>;
  progressNotes: Array<{ text: string; sentAt: string }>;
  linearSyncStatus: string;
  linearSyncRevision: number;
  technicalAnalysis: string;
  // Snapshot sent to the interpreter: version, R*/Q* identifiers and the lists they index.
  contextVersion: number;
  contextRequirements: string[];
  contextOpenQuestions: string[];
}

/** An action that cannot be applied; it is skipped and recorded, and the rest of the batch continues. */
class SkippedActionError extends Error {}

const closedLinearStates = new Set(['completed', 'canceled', 'duplicate', 'deleted']);

function itemIds(prefix: 'R' | 'Q', values: string[]): Array<{ id: string; text: string }> {
  return values.map((text, index) => ({ id: `${prefix}${index + 1}`, text }));
}

function resolveItemIds(prefix: 'R' | 'Q', ids: string[], snapshot: string[], demandId: number): string[] {
  const label = prefix === 'R' ? 'requisito' : 'dúvida';
  return ids.map((rawId) => {
    const id = rawId.trim().toUpperCase();
    const match = new RegExp(`^${prefix}(\\d+)$`).exec(id);
    const text = match ? snapshot[Number(match[1]) - 1] : undefined;
    if (text === undefined) {
      throw new SkippedActionError(`o ${label} ${rawId} não existe na demanda ${demandId}`);
    }
    return text;
  });
}

interface ProjectRow {
  id: number;
  name: string;
  description: string;
  repository_path: string;
  reference_branch: string;
  linear_team_id: string;
  linear_project_id: string;
  analysis_instructions: string;
}

const conversationSummaryLimit = 1_600;

async function lockProjects<T>(projectIds: number[], work: () => Promise<T>): Promise<T> {
  const client = await pool.connect();
  const locked: number[] = [];
  try {
    for (const projectId of [...new Set(projectIds)].sort((a, b) => a - b)) {
      await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [`whatsapp-observer-project:${projectId}`]);
      locked.push(projectId);
    }
    return await work();
  } finally {
    try {
      for (const projectId of locked.reverse()) {
        await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [`whatsapp-observer-project:${projectId}`]);
      }
    } finally {
      client.release();
    }
  }
}

function mediaMimeType(media: Record<string, unknown>): string {
  const mimeType = typeof media.mimetype === 'string' ? media.mimetype : '';
  return mimeType.startsWith('audio/') ? mimeType : 'audio/ogg';
}

async function loadAudioBytes(message: StoredMessage): Promise<Buffer> {
  if (message.audioBase64) {
    const bytes = Buffer.from(message.audioBase64.replace(/\s/g, ''), 'base64');
    if (!bytes.length) throw new MediaUnavailableError('O áudio recebido está vazio');
    if (bytes.length > config.maxAudioBytes) throw new MediaUnavailableError('O áudio excede MAX_AUDIO_BYTES');
    return bytes;
  }
  return downloadWhatsappMedia(message.provider, message.media, config.maxAudioBytes, 'áudio');
}

async function loadVideoBytes(message: StoredMessage, storedBase64 = message.videoBase64): Promise<Buffer> {
  if (storedBase64) {
    const bytes = Buffer.from(storedBase64.replace(/\s/g, ''), 'base64');
    if (!bytes.length) throw new Error('O vídeo recebido está vazio');
    if (bytes.length > config.maxVideoBytes) throw new Error('O vídeo excede MAX_VIDEO_BYTES');
    return bytes;
  }
  return downloadWhatsappMedia(message.provider, message.media, config.maxVideoBytes, 'vídeo');
}

async function transcribeBatchAudios(batchId: number): Promise<void> {
  const result = await pool.query<{
    id: number;
    provider: string;
    audio_base64: string | null;
    media: Record<string, unknown>;
    transcript_status: string;
    media_download_status: string | null;
    media_download_error: string | null;
  }>(
    `SELECT m.id, c.provider, m.audio_base64, m.media, m.transcript_status,
       j.status AS media_download_status, j.last_error AS media_download_error
     FROM batch_messages bm
     JOIN messages m ON m.id = bm.message_id
     JOIN conversations c ON c.id = m.conversation_id
     LEFT JOIN media_download_jobs j ON j.message_id = m.id
     WHERE bm.batch_id = $1 AND m.kind = 'audio'
       AND m.transcript_status <> 'done'
     ORDER BY m.sent_at, m.id`,
    [batchId]
  );

  for (const row of result.rows) {
    if (!row.audio_base64 && row.media_download_status === 'failed') {
      throw new MediaUnavailableError(row.media_download_error || 'O áudio não foi preservado antes de expirar no provedor');
    }
    const message: StoredMessage = {
      id: row.id,
      provider: row.provider as StoredMessage['provider'],
      instance: '',
      remoteJid: '',
      externalMessageId: '',
      sentAt: new Date(),
      senderJid: '',
      senderName: '',
      fromMe: false,
      kind: 'audio',
      text: '',
      media: row.media,
      audioBase64: row.audio_base64,
      videoBase64: null,
      mediaBase64: null,
      transcript: null,
      transcriptStatus: row.transcript_status
    };
    try {
      const bytes = await loadAudioBytes(message);
      const transcript = await transcribeAudio(bytes, mediaMimeType(row.media));
      await pool.query(
        `UPDATE messages SET transcript = $2, transcript_status = 'done',
          transcript_error = NULL, audio_base64 = COALESCE(audio_base64, $3)
         WHERE id = $1`,
        [row.id, transcript, bytes.toString('base64')]
      );
    } catch (error) {
      const messageText = error instanceof Error ? error.message.slice(0, 800) : String(error).slice(0, 800);
      await pool.query(
        `UPDATE messages SET transcript_status = 'failed', transcript_error = $2 WHERE id = $1`,
        [row.id, messageText]
      );
      throw error;
    }
  }
}

function videoMimeType(media: Record<string, unknown>): string {
  const mimeType = typeof media.mimetype === 'string' ? media.mimetype : '';
  return mimeType.startsWith('video/') ? mimeType : 'video/mp4';
}

async function prepareBatchVideos(messages: StoredMessage[]): Promise<PreparedBatchVideo[]> {
  const videos = messages.filter((message) => message.kind === 'video');
  const frameCounts = allocateVideoFrameCounts(videos.length);
  const preparedVideos: PreparedBatchVideo[] = [];
  let currentMessage: StoredMessage | undefined;
  try {
    for (const [index, message] of videos.entries()) {
      currentMessage = message;
      const stored = await pool.query<{ video_base64: string | null }>(
        'SELECT video_base64 FROM messages WHERE id = $1', [message.id]
      );
      const bytes = await loadVideoBytes(message, stored.rows[0]?.video_base64 ?? null);
      await pool.query(
        'UPDATE messages SET video_base64 = COALESCE(video_base64, $2) WHERE id = $1',
        [message.id, bytes.toString('base64')]
      );
      const prepared = await prepareVideo(bytes, videoMimeType(message.media), {
        frameCount: frameCounts[index] ?? 0,
        transcribe: message.transcriptStatus !== 'done'
      });
      if (message.transcriptStatus === 'done') prepared.transcript = message.transcript;
      preparedVideos.push({ messageId: message.id, prepared });
      if (message.transcriptStatus !== 'done') {
        message.transcript = prepared.transcript;
        message.transcriptStatus = 'done';
        await pool.query(
          `UPDATE messages SET transcript = $2, transcript_status = 'done', transcript_error = NULL,
             media = media || $3::jsonb
           WHERE id = $1`,
          [message.id, prepared.transcript, JSON.stringify({
            videoAnalysis: {
              durationSeconds: prepared.durationSeconds,
              extractedFrames: prepared.frames.length
            }
          })]
        );
      }
    }
    return preparedVideos;
  } catch (error) {
    if (currentMessage) {
      const errorText = error instanceof Error ? error.message.slice(0, 800) : String(error).slice(0, 800);
      if (currentMessage.transcriptStatus !== 'done') {
        await pool.query(
          `UPDATE messages SET transcript_status = 'failed', transcript_error = $2 WHERE id = $1`,
          [currentMessage.id, errorText]
        );
      }
    }
    await Promise.allSettled(preparedVideos.map(({ prepared }) => prepared.cleanup()));
    throw error;
  }
}

async function readBatch(batchId: number): Promise<{ batch: BatchRow; messages: StoredMessage[] }> {
  const batchResult = await pool.query<BatchRow>(
    `SELECT b.id, c.id AS conversation_id, c.provider, c.instance, c.remote_jid,
       c.memory_summary, c.decisions
     FROM batches b JOIN conversations c ON c.id = b.conversation_id
     WHERE b.id = $1`,
    [batchId]
  );
  const batch = batchResult.rows[0];
  if (!batch) throw new Error(`Lote ${batchId} não encontrado`);
  const messageResult = await pool.query<{
    id: number;
    external_message_id: string;
    sent_at: Date;
    sender_jid: string;
    sender_name: string;
    from_me: boolean;
    kind: StoredMessage['kind'];
    text: string;
    media: Record<string, unknown>;
    audio_base64: string | null;
    media_base64: string | null;
    transcript: string | null;
    transcript_status: string;
  }>(
    `SELECT m.id, m.external_message_id, m.sent_at, m.sender_jid, m.sender_name,
       m.from_me, m.kind, m.text, m.media, m.audio_base64, m.media_base64, m.transcript, m.transcript_status
     FROM batch_messages bm JOIN messages m ON m.id = bm.message_id
     WHERE bm.batch_id = $1 ORDER BY m.sent_at, m.id`,
    [batchId]
  );
  const messages = messageResult.rows.map((row): StoredMessage => ({
    id: row.id,
    provider: batch.provider as StoredMessage['provider'],
    instance: batch.instance,
    remoteJid: batch.remote_jid,
    externalMessageId: row.external_message_id,
    sentAt: row.sent_at,
    senderJid: row.sender_jid,
    senderName: row.sender_name,
    fromMe: row.from_me,
    kind: row.kind,
    text: row.text,
    media: row.media,
    audioBase64: row.audio_base64,
    videoBase64: null,
    mediaBase64: row.media_base64,
    transcript: row.transcript,
    transcriptStatus: row.transcript_status
  }));
  return { batch, messages };
}

async function buildContext(batch: BatchRow, messages: StoredMessage[]): Promise<{
  context: ObserverContext;
  projects: ProjectRow[];
  demands: ExistingDemand[];
}> {
  const projectResult = await pool.query<ProjectRow>(
    `SELECT p.id, p.name, p.description, p.repository_path, p.reference_branch,
       p.linear_team_id, p.linear_project_id, p.analysis_instructions
     FROM project_conversations pc JOIN projects p ON p.id = pc.project_id
     WHERE pc.conversation_id = $1 AND p.active ORDER BY p.id`,
    [batch.conversation_id]
  );
  const projects = projectResult.rows;
  const demands: ExistingDemand[] = [];
  const aiProjects: ObserverContext['projects'] = [];

  for (const project of projects) {
    const demandResult = await pool.query<{
      id: number;
      version: number;
      title: string;
      summary: string;
      demand_type: string;
      status: string;
      requirements: string[];
      open_questions: string[];
      conversation_context: string;
      linear_issue_id: string | null;
      linear_issue_identifier: string | null;
      linear_state_type: string | null;
      origin_conversation_id: number | null;
      is_current_conversation: boolean;
      created_at: Date;
      updated_at: Date;
      linear_sync_status: string;
      linear_sync_revision: number;
      technical_analysis: string;
      progress_notes: Array<{ text: string; sentAt: string }>;
    }>(
      `WITH classified AS (
         SELECT d.*,
           (COALESCE(d.origin_conversation_id = $2, false) OR EXISTS (
             SELECT 1 FROM demand_messages dm JOIN messages m ON m.id = dm.message_id
             WHERE dm.demand_id = d.id AND m.conversation_id = $2
           )) AS is_current_conversation
         FROM demands d
         WHERE d.project_id = $1 AND d.status <> 'cancelled'
           AND COALESCE(d.linear_state_type, '') NOT IN ('completed', 'canceled', 'duplicate', 'deleted')
       ), ranked AS (
         SELECT classified.*, ROW_NUMBER() OVER (
           PARTITION BY is_current_conversation ORDER BY updated_at DESC, id DESC
         ) AS candidate_position
         FROM classified
       )
       SELECT id, version, title, summary, demand_type, status, requirements,
         open_questions, conversation_context, linear_issue_id, linear_issue_identifier,
         linear_state_type, origin_conversation_id, created_at, updated_at, progress_notes,
         linear_sync_status, linear_sync_revision, technical_analysis, is_current_conversation
       FROM ranked
       WHERE (is_current_conversation AND candidate_position <= 25)
          OR (NOT is_current_conversation AND candidate_position <= 10)
       ORDER BY is_current_conversation DESC, updated_at DESC, id DESC`,
      [project.id, batch.conversation_id]
    );
    const excerptsByDemand = new Map<number, ExistingDemand['evidenceExcerpts']>();
    const candidateIds = demandResult.rows.map((row) => row.id);
    if (candidateIds.length) {
      const excerpts = await pool.query<{
        demand_id: number;
        sent_at: Date;
        sender: string;
        text: string;
      }>(
        `WITH ranked AS (
           SELECT dm.demand_id, m.sent_at,
             CASE WHEN m.from_me THEN 'Operador' ELSE COALESCE(NULLIF(BTRIM(m.sender_name), ''), 'Cliente') END AS sender,
             LEFT(COALESCE(NULLIF(BTRIM(m.transcript), ''), NULLIF(BTRIM(m.text), '')), 200) AS text,
             ROW_NUMBER() OVER (PARTITION BY dm.demand_id ORDER BY m.sent_at DESC, m.id DESC) AS position
           FROM demand_messages dm JOIN messages m ON m.id = dm.message_id
           WHERE dm.demand_id = ANY($1::bigint[])
             AND COALESCE(NULLIF(BTRIM(m.transcript), ''), NULLIF(BTRIM(m.text), '')) IS NOT NULL
             AND BTRIM(COALESCE(NULLIF(BTRIM(m.transcript), ''), NULLIF(BTRIM(m.text), ''))) <> ''
         )
         SELECT demand_id, sent_at, sender, text FROM ranked WHERE position <= 3
         ORDER BY demand_id, sent_at DESC`,
        [candidateIds]
      );
      for (const row of excerpts.rows) {
        const list = excerptsByDemand.get(row.demand_id) ?? [];
        list.push({ sentAt: row.sent_at.toISOString(), sender: row.sender, text: row.text });
        excerptsByDemand.set(row.demand_id, list);
      }
    }
    const projectDemands = demandResult.rows.map((row): ExistingDemand => ({
      id: row.id,
      version: row.version,
      projectId: project.id,
      title: row.title,
      summary: row.summary,
      type: row.demand_type,
      status: row.status,
      requirements: row.requirements,
      openQuestions: row.open_questions,
      demandContext: row.conversation_context,
      linearIssueId: row.linear_issue_id,
      linearIssueIdentifier: row.linear_issue_identifier,
      linearStateType: row.linear_state_type,
      originConversationId: row.origin_conversation_id,
      origin: row.is_current_conversation ? 'this_conversation' : 'other_conversation',
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      evidenceExcerpts: excerptsByDemand.get(row.id) ?? [],
      progressNotes: row.progress_notes ?? [],
      linearSyncStatus: row.linear_sync_status,
      linearSyncRevision: row.linear_sync_revision,
      technicalAnalysis: row.technical_analysis,
      contextVersion: row.version,
      contextRequirements: [...row.requirements],
      contextOpenQuestions: [...row.open_questions]
    }));
    demands.push(...projectDemands);
    aiProjects.push({
      id: project.id,
      name: project.name,
      description: project.description,
      technicalInstructions: project.analysis_instructions,
      demands: projectDemands.map((demand) => ({
        id: demand.id,
        version: demand.version,
        title: demand.title,
        summary: demand.summary,
        type: demand.type,
        status: demand.status,
        linearStateType: demand.linearStateType,
        origin: demand.origin,
        requirements: itemIds('R', demand.requirements),
        openQuestions: itemIds('Q', demand.openQuestions),
        linearIdentifier: demand.linearIssueIdentifier,
        createdAt: demand.createdAt,
        updatedAt: demand.updatedAt,
        evidenceExcerpts: demand.evidenceExcerpts
      }))
    });
  }

  const previous = await pool.query<{
    id: number;
    text: string;
    transcript: string | null;
    kind: string;
    sent_at: Date;
    sender_name: string;
    sender_jid: string;
    from_me: boolean;
  }>(
    `SELECT m.id, m.text, m.transcript, m.kind, m.sender_name, m.sender_jid, m.from_me, m.sent_at
     FROM messages m
     WHERE m.conversation_id = $1
       AND NOT EXISTS (
         SELECT 1 FROM batch_messages bm JOIN batches b ON b.id = bm.batch_id
         WHERE bm.message_id = m.id AND b.id >= $2
       )
       AND m.sent_at >= now() - ($3::double precision * interval '1 hour')
     ORDER BY m.sent_at DESC, m.id DESC LIMIT 8`,
    [batch.conversation_id, batch.id, config.recentContextHours]
  );
  const groupConversation = batch.remote_jid.endsWith('@g.us');
  const speaker = (fromMe: boolean) => fromMe
    ? 'Operador'
    : groupConversation ? 'Participante do grupo' : 'Cliente';
  const recentMessages = previous.rows.reverse().map((row) => ({
    id: String(row.id),
    sentAt: row.sent_at.toISOString(),
    sender: speaker(row.from_me),
    fromMe: row.from_me,
    text: row.transcript || row.text || `[${row.kind}]`
  }));
  const batchMessages = messages.map((message) => {
    const textParts = [message.text.trim()];
    if (message.transcript?.trim()) {
      textParts.push(message.kind === 'video'
        ? `Fala identificada no vídeo: ${message.transcript.trim()}`
        : `Transcrição do áudio: ${message.transcript.trim()}`);
    } else if (message.kind === 'video' && !message.text.trim()) {
      textParts.push('[vídeo sem legenda ou fala transcrita]');
    }
    return {
      id: String(message.id),
      sentAt: message.sentAt.toISOString(),
      sender: speaker(message.fromMe),
      fromMe: message.fromMe,
      kind: message.kind,
      text: textParts.filter(Boolean).join('\n') || `[${message.kind}]`
    };
  });

  return {
    projects,
    demands,
    context: {
      conversation: {
        provider: batch.provider,
        instance: batch.instance,
        remoteJid: batch.remote_jid,
        summary: batch.memory_summary,
        decisions: Array.isArray(batch.decisions) ? batch.decisions.slice(-20) : []
      },
      recentMessages,
      projects: aiProjects,
      batchMessages,
      videoFrames: []
    }
  };
}

function cleanList(values: string[], maxItems: number, maxLength: number): string[] {
  return values
    .filter((value) => typeof value === 'string')
    .map((value) => value.trim().slice(0, maxLength))
    .filter(Boolean)
    .slice(0, maxItems);
}

async function queueDemandMedia(client: PoolClient, demandId: number, messageIds: bigint[]): Promise<void> {
  if (!messageIds.length) return;
  await client.query(
    `INSERT INTO demand_media(demand_id, message_id)
     SELECT $1, m.id FROM messages m
     WHERE m.id = ANY($2::bigint[]) AND m.kind IN ('audio', 'video', 'media')
     ON CONFLICT (demand_id, message_id) DO NOTHING`,
    [demandId, messageIds.map((id) => id.toString())]
  );
}

/**
 * Applies one interpreter action. Throws SkippedActionError when the action cannot be applied;
 * returns warnings for parts that were applied only partially (for example, list limits).
 */
async function upsertDemand(
  client: PoolClient,
  projectId: number,
  action: Interpretation['actions'][number],
  evidenceIds: string[],
  demands: ExistingDemand[],
  originConversationId: number
): Promise<string[]> {
  const title = action.title.trim().slice(0, 140);
  const summary = action.summary.trim().slice(0, 1_800);
  const requirements = cleanList(action.requirements, 8, 400);
  const openQuestions = cleanList(action.openQuestions, 4, 300);
  const demandContext = action.demandContext.trim().slice(0, 400);
  const warnings: string[] = [];
  if (action.confidence < 0.55) {
    throw new SkippedActionError(`confiança ${action.confidence.toFixed(2)} abaixo do mínimo de 0,55`);
  }

  let existing: ExistingDemand | undefined;
  if (action.demandId !== null) {
    existing = demands.find((demand) => demand.id === action.demandId && demand.projectId === projectId);
  }
  if (existing) {
    // Several actions in one batch may target the same card; all of them refer to the version sent in the context.
    if (action.demandVersion !== null && action.demandVersion !== existing.contextVersion) {
      throw new Error(`A demanda ${existing.id} mudou durante a interpretação; o lote será reinterpretado`);
    }
    const nextTitle = title || existing.title;
    const nextSummary = summary || existing.summary;
    if (nextTitle.length < 6 || nextSummary.length < 5) {
      throw new SkippedActionError('título ou resumo curto demais');
    }
    const nextType = action.type || existing.type;

    const removedRequirements = resolveItemIds('R', action.requirementsToRemove, existing.contextRequirements, existing.id);
    const resolvedQuestions = resolveItemIds('Q', action.openQuestionsToResolve, existing.contextOpenQuestions, existing.id);
    const nextRequirements = existing.requirements.filter((value) => !removedRequirements.includes(value));
    const overflowRequirements: string[] = [];
    for (const addition of cleanList(action.requirementsToAdd, 8, 400)) {
      if (nextRequirements.some((value) => value.toLocaleLowerCase() === addition.toLocaleLowerCase())) continue;
      if (nextRequirements.length >= 8) overflowRequirements.push(addition);
      else nextRequirements.push(addition);
    }
    if (overflowRequirements.length) {
      warnings.push(`a demanda ${existing.id} chegou ao limite de 8 requisitos; não incluídos: ${overflowRequirements.join(' | ')}`);
    }
    const nextOpenQuestions = existing.openQuestions.filter((value) => !resolvedQuestions.includes(value));
    const overflowQuestions: string[] = [];
    for (const addition of cleanList(action.openQuestionsToAdd, 4, 300)) {
      if (nextOpenQuestions.some((value) => value.toLocaleLowerCase() === addition.toLocaleLowerCase())) continue;
      if (nextOpenQuestions.length >= 4) overflowQuestions.push(addition);
      else nextOpenQuestions.push(addition);
    }
    if (overflowQuestions.length) {
      warnings.push(`a demanda ${existing.id} chegou ao limite de 4 dúvidas; não incluídas: ${overflowQuestions.join(' | ')}`);
    }

    const nextDemandContext = demandContext || existing.demandContext;
    const progressNote = action.progressNote.trim().slice(0, 300);
    const repeatedProgressNote = existing.progressNotes.at(-1)?.text === progressNote;
    const nextProgressNotes = progressNote && !repeatedProgressNote
      ? [...existing.progressNotes, { text: progressNote, sentAt: new Date().toISOString() }].slice(-3)
      : existing.progressNotes;
    const nextStatus = action.action === 'cancel' ? 'cancelled' : action.ready ? 'ready' : existing.status;
    const changed = nextTitle !== existing.title || nextSummary !== existing.summary || nextType !== existing.type ||
      JSON.stringify(nextRequirements) !== JSON.stringify(existing.requirements) ||
      JSON.stringify(nextOpenQuestions) !== JSON.stringify(existing.openQuestions) ||
      nextStatus !== existing.status || nextDemandContext !== existing.demandContext ||
      JSON.stringify(nextProgressNotes) !== JSON.stringify(existing.progressNotes);
    if (changed) {
      await client.query(
        `UPDATE demands SET title = $2, summary = $3, demand_type = $4, status = $5,
           requirements = $6::jsonb, acceptance_criteria = '[]'::jsonb, open_questions = $7::jsonb,
           conversation_context = $8, progress_notes = $9::jsonb, version = version + 1,
           technical_analysis = '',
           linear_sync_revision = linear_sync_revision + 1,
           linear_next_attempt_at = now(),
           linear_sync_status = CASE
             WHEN linear_sync_status = 'syncing' THEN 'syncing'
             ELSE 'pending'
           END,
           updated_at = now()
         WHERE id = $1`,
        [existing.id, nextTitle, nextSummary, nextType, nextStatus,
          JSON.stringify(nextRequirements), JSON.stringify(nextOpenQuestions), nextDemandContext,
          JSON.stringify(nextProgressNotes)]
      );
      existing.version += 1;
      existing.title = nextTitle;
      existing.summary = nextSummary;
      existing.type = nextType;
      existing.status = nextStatus;
      existing.requirements = nextRequirements;
      existing.openQuestions = nextOpenQuestions;
      existing.demandContext = nextDemandContext;
      existing.progressNotes = nextProgressNotes;
      existing.technicalAnalysis = '';
    }
    const messageIds = evidenceIds.map((value) => BigInt(value));
    for (const messageId of messageIds) {
      await client.query(
        'INSERT INTO demand_messages(demand_id, message_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [existing.id, messageId.toString()]
      );
    }
    await queueDemandMedia(client, existing.id, messageIds);
    return warnings;
  }

  if (action.action !== 'new' || action.demandId !== null) {
    throw new SkippedActionError(`a demanda ${action.demandId} não está entre os candidatos`);
  }
  if (title.length < 6 || summary.length < 5) throw new SkippedActionError('título ou resumo curto demais');
  if (!requirements.length && action.ready) throw new SkippedActionError('demanda marcada como pronta sem requisitos');
  if (!requirements.length && summary.length < 30) throw new SkippedActionError('demanda sem requisitos e com resumo curto demais');
  const related = action.relatedDemandId === null
    ? undefined
    : demands.find((demand) => demand.id === action.relatedDemandId && demand.projectId === projectId);
  if (action.relatedDemandId !== null && !related) {
    throw new SkippedActionError(`a relação aponta para a demanda ${action.relatedDemandId}, que não está entre os candidatos`);
  }

  const messageIds = evidenceIds.map((value) => BigInt(value));
  const nextStatus = action.ready ? 'ready' : 'pending_context';
  const created = await client.query<{ id: number }>(
    `INSERT INTO demands(
       project_id, title, summary, demand_type, status, requirements, acceptance_criteria,
       open_questions, conversation_context, origin_conversation_id, progress_notes, linear_sync_status, linear_sync_revision
     ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, '[]'::jsonb, $7::jsonb, $8, $9, '[]'::jsonb, $10, $11)
     RETURNING id`,
    [
      projectId, title, summary, action.type, nextStatus,
      JSON.stringify(requirements), JSON.stringify(openQuestions), demandContext, originConversationId, 'pending', 1
    ]
  );
  const demandId = created.rows[0]!.id;
  if (related) {
    await client.query(
      `INSERT INTO demand_relations(demand_id, related_demand_id, reason)
       VALUES ($1, $2, $3) ON CONFLICT (demand_id, related_demand_id) DO UPDATE SET reason = EXCLUDED.reason`,
      [demandId, related.id, action.matchReason.trim().slice(0, 500)]
    );
  }
  for (const messageId of messageIds) {
    await client.query(
      'INSERT INTO demand_messages(demand_id, message_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [demandId, messageId.toString()]
    );
  }
  await queueDemandMedia(client, demandId, messageIds);
  demands.push({
    id: demandId,
    version: 1,
    projectId,
    title,
    summary,
    type: action.type,
    status: nextStatus,
    requirements,
    openQuestions,
    demandContext,
    linearIssueId: null,
    linearIssueIdentifier: null,
    linearStateType: null,
    originConversationId,
    origin: 'this_conversation',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    evidenceExcerpts: [],
    progressNotes: [],
    linearSyncStatus: 'pending',
    linearSyncRevision: 1,
    technicalAnalysis: '',
    contextVersion: 1,
    contextRequirements: requirements,
    contextOpenQuestions: openQuestions
  });
  return warnings;
}

interface ClosedDemand {
  id: number;
  title: string;
  summary: string;
  stateType: string;
  identifier: string | null;
}

/** A demand of the project that is closed in Linear (or cancelled here), so it is never offered as a candidate. */
async function findClosedDemand(client: PoolClient, demandId: number, projectId: number): Promise<ClosedDemand | null> {
  const result = await client.query<{
    id: number; title: string; summary: string; status: string;
    linear_state_type: string | null; linear_issue_identifier: string | null;
  }>(
    `SELECT id, title, summary, status, linear_state_type, linear_issue_identifier
     FROM demands WHERE id = $1 AND project_id = $2`,
    [demandId, projectId]
  );
  const row = result.rows[0];
  if (!row) return null;
  const stateType = row.status === 'cancelled' ? 'canceled' : row.linear_state_type ?? '';
  if (!closedLinearStates.has(stateType)) return null;
  return { id: row.id, title: row.title, summary: row.summary, stateType, identifier: row.linear_issue_identifier };
}

/**
 * An update aimed at a closed card becomes a new card related to it, as long as it brings a new
 * request (requirements or questions). Progress notes alone about a closed card are not a new demand.
 */
function relatedActionForClosedDemand(
  action: Interpretation['actions'][number],
  closed: ClosedDemand
): Interpretation['actions'][number] | null {
  if (action.action !== 'update' || (!action.requirementsToAdd.length && !action.openQuestionsToAdd.length)) return null;
  const cardName = closed.identifier ?? `#${closed.id}`;
  return {
    ...action,
    action: 'new',
    demandId: null,
    demandVersion: null,
    demandRelation: 'related_uncertain',
    relatedDemandId: closed.id,
    matchReason: `O card ${cardName} já estava encerrado no Linear (${closed.stateType}). ${action.matchReason}`.slice(0, 500),
    title: action.title || closed.title,
    summary: action.summary || closed.summary,
    requirements: action.requirementsToAdd,
    openQuestions: action.openQuestionsToAdd,
    requirementsToAdd: [],
    requirementsToRemove: [],
    openQuestionsToAdd: [],
    openQuestionsToResolve: [],
    progressNote: ''
  };
}

function describeAction(action: Interpretation['actions'][number]): string {
  const target = action.demandId === null ? '' : ` na demanda ${action.demandId}`;
  const label = (action.title || action.decision || action.matchReason).trim().slice(0, 80);
  return `ação ${action.action}${target}${label ? ` ("${label}")` : ''}`;
}

async function applyInterpretation(
  batch: BatchRow,
  messages: StoredMessage[],
  interpretation: Interpretation,
  projects: ProjectRow[],
  demands: ExistingDemand[]
): Promise<void> {
  const allowedProjectIds = new Set(projects.map((project) => project.id));
  const messageIds = new Set(messages.map((message) => message.id));
  const decisions = Array.isArray(batch.decisions) ? batch.decisions.slice(-40) : [];
  const notices: Array<{ message: string; demandId: number | null }> = [];
  const skip = (action: Interpretation['actions'][number], reason: string) => {
    notices.push({ message: `Lote ${batch.id}: ${describeAction(action)} descartada: ${reason}`, demandId: action.demandId });
  };

  await inTransaction(async (client) => {
    for (const [index, original] of interpretation.actions.entries()) {
      let action = original;
      if (action.action === 'ignore') continue;
      if (action.projectRelevance !== 'direct') {
        skip(action, `relevância ${action.projectRelevance} para o projeto`);
        continue;
      }
      const evidence = action.evidenceMessageIds
        .filter((id) => Number.isSafeInteger(Number(id)) && messageIds.has(Number(id)));
      if (!evidence.length) {
        skip(action, 'nenhuma evidência pertence ao lote atual');
        continue;
      }
      const projectId = action.projectId;
      if (projectId === null || !allowedProjectIds.has(projectId)) {
        skip(action, `o projeto ${projectId} não está vinculado à conversa`);
        continue;
      }

      if (action.action === 'decision') {
        const decision = action.decision.trim().slice(0, 1_000);
        if (decision) decisions.push({ projectId, text: decision, messageIds: evidence });
        continue;
      }

      let candidates = demands;
      const target = action.demandId === null
        ? undefined
        : demands.find((demand) => demand.id === action.demandId && demand.projectId === projectId);
      if (action.demandId !== null && !target) {
        const closed = await findClosedDemand(client, action.demandId, projectId);
        const converted = closed ? relatedActionForClosedDemand(action, closed) : null;
        if (!closed || !converted) {
          skip(action, closed
            ? `o card ${closed.identifier ?? `#${closed.id}`} está encerrado no Linear (${closed.stateType}) e a ação não traz pedido novo`
            : `a demanda ${action.demandId} não está entre os candidatos`);
          continue;
        }
        action = converted;
        // The closed card is not a candidate; it is only the target of the "related" link.
        candidates = [...demands, { id: closed.id, projectId } as ExistingDemand];
      }

      await client.query(`SAVEPOINT observer_action_${index}`);
      try {
        const warnings = await upsertDemand(client, projectId, action, evidence, candidates, batch.conversation_id);
        if (candidates !== demands) {
          const created = candidates.at(-1);
          if (created && created.id !== action.relatedDemandId) demands.push(created);
        }
        await client.query(`RELEASE SAVEPOINT observer_action_${index}`);
        for (const warning of warnings) {
          notices.push({ message: `Lote ${batch.id}: ${describeAction(action)} aplicada parcialmente: ${warning}`, demandId: action.demandId });
        }
      } catch (error) {
        if (!(error instanceof SkippedActionError)) throw error;
        await client.query(`ROLLBACK TO SAVEPOINT observer_action_${index}`);
        skip(action, error.message);
      }
    }

    await client.query(
      `UPDATE conversations SET memory_summary = $2, decisions = $3::jsonb, updated_at = now()
       WHERE id = $1`,
      [batch.conversation_id, interpretation.conversationSummary.trim().slice(0, conversationSummaryLimit), JSON.stringify(decisions.slice(-40))]
    );
  });

  for (const notice of notices) {
    await recordError('interpretation', new Error(notice.message), { batchId: batch.id, demandId: notice.demandId });
  }
}

export async function processBatchInterpretation(batchId: number): Promise<void> {
  await transcribeBatchAudios(batchId);
  const { batch, messages } = await readBatch(batchId);
  const linkResult = await pool.query<{ id: number }>(
    `SELECT p.id FROM project_conversations pc JOIN projects p ON p.id = pc.project_id
     WHERE pc.conversation_id = $1 AND p.active ORDER BY p.id`,
    [batch.conversation_id]
  );
  const projectIds = linkResult.rows.map((row) => row.id);
  if (!projectIds.length) return;
  const preparedVideos = await prepareBatchVideos(messages);
  try {
    await lockProjects(projectIds, async () => {
      const { context, projects, demands } = await buildContext(batch, messages);
      const videosById = new Map(preparedVideos.map((video) => [video.messageId, video.prepared]));
      context.videoFrames = preparedVideos.flatMap(({ messageId, prepared }) => prepared.frames.map((frame, index) => ({
        messageId: String(messageId),
        frameNumber: index + 1,
        timestampSeconds: frame.timestampSeconds,
        durationSeconds: prepared.durationSeconds
      })));
      const imagePaths = preparedVideos.flatMap(({ prepared }) => prepared.frames.map((frame) => frame.path));
      for (const message of context.batchMessages) {
        if (message.kind === 'video' && !videosById.get(Number(message.id))?.frames.length) {
          message.text += '\n[quadros de vídeo não anexados]';
        }
      }
      const interpretation = await interpret(context, imagePaths);
      if (interpretation.conversationSummary.length > conversationSummaryLimit || interpretation.actions.length > 40) {
        throw new Error('A interpretação excedeu os limites da aplicação');
      }
      await applyInterpretation(batch, messages, interpretation, projects, demands);
    });
  } finally {
    await Promise.allSettled(preparedVideos.map(({ prepared }) => prepared.cleanup()));
  }
}
