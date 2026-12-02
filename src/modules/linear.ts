import { config } from '../config.js';

interface GraphQlResult<T> {
  data?: T;
  errors?: Array<{ message?: string }>;
}

export interface LinearProject {
  name: string;
  linearTeamId: string;
  linearProjectId: string;
}

export interface LinearDemand {
  id: number;
  title: string;
  summary: string;
  demandType: string;
  status: string;
  requirements: string[];
  openQuestions: string[];
  demandContext: string;
  technicalAnalysis: string;
  progressNotes: Array<{ text: string; sentAt: string }>;
  possibleRelations: Array<{ identifier: string | null; title: string; reason: string }>;
  linearIssueId: string | null;
}

export interface LinearIssue {
  id: string;
  identifier: string;
  url: string;
  title: string;
  stateType: string;
}

interface LinearIssuePayload {
  id: string;
  identifier: string;
  url: string;
  title: string;
  state: { type: string } | null;
}

function mapLinearIssue(issue: LinearIssuePayload): LinearIssue {
  return { id: issue.id, identifier: issue.identifier, url: issue.url, title: issue.title, stateType: issue.state?.type ?? '' };
}

interface LinearFileUpload {
  success: boolean;
  uploadFile: {
    uploadUrl: string;
    assetUrl: string;
    headers: Array<{ key: string; value: string }>;
  } | null;
}

interface LinearLabel {
  id: string;
  name: string;
  color: string;
}

interface LinearLabelSpec {
  name: string;
  color: string;
}

interface LinearWorkflowState {
  id: string;
  name: string;
  type: string;
}

async function graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  if (!config.linearApiKey) throw new Error('LINEAR_API_KEY não configurada');
  const response = await fetch('https://api.linear.app/graphql', {
    method: 'POST',
    headers: {
      Authorization: config.linearApiKey,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(30_000)
  });
  let payload: GraphQlResult<T>;
  try {
    payload = await response.json() as GraphQlResult<T>;
  } catch {
    throw new Error(`Linear respondeu HTTP ${response.status} sem JSON válido`);
  }
  if (!response.ok || payload.errors?.length) {
    const detail = payload.errors?.map((entry) => entry.message).filter(Boolean).join('; ');
    throw new Error(`Linear HTTP ${response.status}: ${(detail || 'falha GraphQL').slice(0, 500)}`);
  }
  if (!payload.data) throw new Error('Linear não retornou data GraphQL');
  return payload.data;
}

export async function uploadLinearFile(
  bytes: Buffer,
  filename: string,
  contentType: string
): Promise<string> {
  const data = await graphql<{ fileUpload: LinearFileUpload }>(
    `mutation ObserverFileUpload($contentType: String!, $filename: String!, $size: Int!) {
      fileUpload(contentType: $contentType, filename: $filename, size: $size) {
        success
        uploadFile { uploadUrl assetUrl headers { key value } }
      }
    }`,
    { contentType, filename, size: bytes.length }
  );
  const { success, uploadFile } = data.fileUpload;
  if (!success || !uploadFile?.uploadUrl || !uploadFile.assetUrl || !uploadFile.headers) {
    throw new Error('Linear não retornou os dados necessários para enviar a mídia');
  }
  const uploadBody = new ArrayBuffer(bytes.length);
  new Uint8Array(uploadBody).set(bytes);
  const headers = new Headers({
    'Content-Type': contentType,
    'Cache-Control': 'public, max-age=31536000'
  });
  for (const header of uploadFile.headers) headers.set(header.key, header.value);
  const response = await fetch(uploadFile.uploadUrl, {
    method: 'PUT',
    headers,
    body: uploadBody,
    signal: AbortSignal.timeout(config.linearFileUploadTimeoutMs)
  });
  if (!response.ok) throw new Error(`Upload de mídia ao Linear respondeu HTTP ${response.status}`);
  return uploadFile.assetUrl;
}

export async function createLinearIssueAttachment(input: {
  issueId: string;
  assetUrl: string;
  title: string;
  subtitle: string;
  metadata: Record<string, unknown>;
}): Promise<string> {
  const data = await graphql<{
    attachmentCreate: { success: boolean; attachment: { id: string } | null };
  }>(
    `mutation CreateObserverIssueAttachment($input: AttachmentCreateInput!) {
      attachmentCreate(input: $input) { success attachment { id } }
    }`,
    {
      input: {
        issueId: input.issueId,
        url: input.assetUrl,
        title: input.title,
        subtitle: input.subtitle,
        metadata: input.metadata
      }
    }
  );
  const attachment = data.attachmentCreate;
  if (!attachment.success || !attachment.attachment?.id) {
    throw new Error('Linear não confirmou o vínculo da mídia com o card');
  }
  return attachment.attachment.id;
}

async function backlogStateIdFor(teamId: string): Promise<string> {
  const data = await graphql<{
    workflowStates: { nodes: LinearWorkflowState[] };
  }>(
    `query ObserverBacklogWorkflowState($filter: WorkflowStateFilter!) {
      workflowStates(filter: $filter, first: 250) { nodes { id name type } }
    }`,
    { filter: { team: { id: { eq: teamId } } } }
  );
  const backlog = data.workflowStates.nodes.find((state) =>
    state.type === 'backlog' && state.name.trim().toLocaleLowerCase() === 'backlog'
  );
  if (!backlog) throw new Error(`A equipe Linear ${teamId} não tem uma coluna Backlog configurada`);
  return backlog.id;
}

function markerFor(demandId: number): string {
  return `<!-- whatsapp-ai-project-observer:demand:${demandId} -->`;
}

function listSection(title: string, values: string[]): string {
  const items = values.map((value) => value.trim()).filter(Boolean);
  return items.length ? `### ${title}\n${items.map((value) => `- ${value}`).join('\n')}` : '';
}

function textSection(title: string, value: string): string {
  const text = value.trim();
  return text ? `### ${title}\n${text}` : '';
}

const progressDateFormat = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo',
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit'
});

function formatProgressDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : progressDateFormat.format(date).replace(',', '');
}

/** Project and type are not repeated here: the issue's Linear project and type label already show them. */
export function buildLinearDescription(demand: LinearDemand): string {
  return [
    textSection('Objetivo e escopo', demand.summary),
    listSection('Requisitos', demand.requirements),
    listSection('Dúvidas pendentes', demand.openQuestions),
    listSection('Andamento', demand.progressNotes.slice(-3).map((note) => `${formatProgressDate(note.sentAt)}: ${note.text}`)),
    listSection('Possível relação', demand.possibleRelations.map((relation) =>
      `${relation.identifier ? `${relation.identifier}: ` : ''}${relation.title} — ${relation.reason}`)),
    textSection('Contexto e decisões', demand.demandContext),
    textSection('Análise técnica (Codex)', demand.technicalAnalysis),
    markerFor(demand.id)
  ].filter(Boolean).join('\n\n');
}

const typeLabelColors: Record<string, string> = {
  feature: '#5E6AD2',
  bug: '#D92D20',
  improvement: '#EAAA08',
  change: '#7F56D9'
};

function labelsFor(demand: LinearDemand): LinearLabelSpec[] {
  const typeLabels: Record<string, string> = {
    feature: 'Funcionalidade',
    bug: 'Bug',
    improvement: 'Melhoria',
    change: 'Alteração'
  };
  const typeName = typeLabels[demand.demandType];
  const typeColor = typeLabelColors[demand.demandType];
  if (!typeName || !typeColor) throw new Error(`Tipo de demanda sem label Linear: ${demand.demandType}`);
  const labels = [{ name: `Tipo: ${typeName}`, color: typeColor }];
  if (demand.status === 'pending_context') {
    labels.push({ name: 'Aguardando contexto', color: '#F79009' });
  }
  return labels;
}

async function ensureLabels(specs: LinearLabelSpec[], teamId: string): Promise<LinearLabel[]> {
  const query = `query ObserverTeamLabels($filter: IssueLabelFilter!) {
    issueLabels(filter: $filter, first: 250) { nodes { id name color } }
  }`;
  const filter = { team: { id: { eq: teamId } } };
  let labels = (await graphql<{ issueLabels: { nodes: LinearLabel[] } }>(query, { filter })).issueLabels.nodes;
  const resolved: LinearLabel[] = [];

  for (const spec of specs) {
    let label = labels.find((candidate) => candidate.name.toLocaleLowerCase() === spec.name.toLocaleLowerCase());
    if (!label) {
      try {
        const created = await graphql<{ issueLabelCreate: { success: boolean; issueLabel: LinearLabel | null } }>(
          `mutation CreateObserverLabel($input: IssueLabelCreateInput!) {
            issueLabelCreate(input: $input) { success issueLabel { id name color } }
          }`,
          { input: { name: spec.name, color: spec.color, teamId } }
        );
        label = created.issueLabelCreate.success ? created.issueLabelCreate.issueLabel ?? undefined : undefined;
      } catch (error) {
        // A concurrent sync may have created the same label. Re-read before failing.
        labels = (await graphql<{ issueLabels: { nodes: LinearLabel[] } }>(query, { filter })).issueLabels.nodes;
        label = labels.find((candidate) => candidate.name.toLocaleLowerCase() === spec.name.toLocaleLowerCase());
        if (!label) throw error;
      }
      if (!label) throw new Error(`Linear não confirmou criação da label ${spec.name}`);
      labels.push(label);
    }
    if (label.color.toLocaleUpperCase() !== spec.color.toLocaleUpperCase()) {
      const updated = await graphql<{ issueLabelUpdate: { success: boolean } }>(
        `mutation UpdateObserverLabelColor($id: String!, $input: IssueLabelUpdateInput!) {
          issueLabelUpdate(id: $id, input: $input) { success }
        }`,
        { id: label.id, input: { color: spec.color } }
      );
      if (!updated.issueLabelUpdate.success) throw new Error(`Linear não confirmou a cor da label ${spec.name}`);
      label.color = spec.color;
    }
    resolved.push(label);
  }
  return resolved;
}

async function syncIssueLabels(issueId: string, labels: LinearLabel[]): Promise<void> {
  const data = await graphql<{ issue: { labels: { nodes: LinearLabel[] } } | null }>(
    `query ObserverIssueLabels($id: String!) {
      issue(id: $id) { labels { nodes { id name } } }
    }`,
    { id: issueId }
  );
  if (!data.issue) throw new Error(`Linear não encontrou a issue ${issueId} para aplicar labels`);
  const expectedIds = new Set(labels.map((label) => label.id));
  const manualLabelIds = data.issue.labels.nodes
    .filter((label) => !/^(Tipo|Projeto): /i.test(label.name) && label.name !== 'Aguardando contexto')
    .map((label) => label.id);
  const labelIds = [...new Set([...manualLabelIds, ...expectedIds])];
  await graphql<{ issueUpdate: { success: boolean } }>(
    `mutation UpdateObserverIssueLabels($id: String!, $input: IssueUpdateInput!) {
      issueUpdate(id: $id, input: $input) { success }
    }`,
    { id: issueId, input: { labelIds } }
  ).then((result) => {
    if (!result.issueUpdate.success) throw new Error(`Linear não confirmou as labels da issue ${issueId}`);
  });
}

async function findExistingIssue(
  demandId: number,
  project: LinearProject
): Promise<LinearIssue | null> {
  const query = `query FindObserverIssue($filter: IssueFilter!) {
    issues(filter: $filter, first: 10) {
      nodes { id identifier title url description state { type } }
    }
  }`;
  const filter: Record<string, unknown> = {
    team: { id: { eq: project.linearTeamId } },
    description: { contains: markerFor(demandId) }
  };
  if (project.linearProjectId) filter.project = { id: { eq: project.linearProjectId } };
  const data = await graphql<{
    issues: { nodes: Array<LinearIssuePayload & { description: string | null }> };
  }>(query, { filter });
  const issue = data.issues.nodes.find((candidate) => candidate.description?.includes(markerFor(demandId)));
  if (!issue) return null;
  return mapLinearIssue(issue);
}

export async function createOrUpdateIssue(
  demand: LinearDemand,
  project: LinearProject
): Promise<LinearIssue> {
  if (!project.linearTeamId) throw new Error(`O projeto ${project.name} não tem Linear Team ID`);
  const description = buildLinearDescription(demand);
  const labels = await ensureLabels(labelsFor(demand), project.linearTeamId);
  let issueId = demand.linearIssueId;
  if (!issueId) {
    const existing = await findExistingIssue(demand.id, project);
    if (existing) issueId = existing.id;
  }

  if (issueId) {
    const data = await graphql<{
      issueUpdate: { success: boolean; issue: LinearIssuePayload | null };
    }>(
      `mutation UpdateObserverIssue($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) {
          success issue { id identifier title url state { type } }
        }
      }`,
      { id: issueId, input: { title: demand.title, description } }
    );
    if (!data.issueUpdate.success || !data.issueUpdate.issue) {
      throw new Error(`Linear não confirmou atualização da demanda ${demand.id}`);
    }
    await syncIssueLabels(issueId, labels);
    return mapLinearIssue(data.issueUpdate.issue);
  }

  const input: Record<string, unknown> = {
    teamId: project.linearTeamId,
    stateId: await backlogStateIdFor(project.linearTeamId),
    title: demand.title,
    description,
    labelIds: labels.map((label) => label.id)
  };
  if (project.linearProjectId) input.projectId = project.linearProjectId;
  const data = await graphql<{
    issueCreate: { success: boolean; issue: LinearIssuePayload | null };
  }>(
    `mutation CreateObserverIssue($input: IssueCreateInput!) {
      issueCreate(input: $input) {
        success issue { id identifier title url state { type } }
      }
    }`,
    { input }
  );
  if (!data.issueCreate.success || !data.issueCreate.issue) {
    throw new Error(`Linear não confirmou criação da demanda ${demand.id}`);
  }
  return mapLinearIssue(data.issueCreate.issue);
}

export async function fetchLinearIssueStates(issueIds: string[]): Promise<Map<string, string | null>> {
  const ids = [...new Set(issueIds)].filter(Boolean).slice(0, 100);
  if (!ids.length) return new Map();
  const data = await graphql<{
    issues: { nodes: Array<{ id: string; state: { type: string } | null }> };
  }>(
    `query ObserverIssueStates($ids: [ID!]!) {
      issues(filter: { id: { in: $ids } }, first: 100) { nodes { id state { type } } }
    }`,
    { ids }
  );
  return new Map(data.issues.nodes.map((issue) => [issue.id, issue.state?.type ?? null]));
}

export async function createRelatedIssueRelation(issueId: string, relatedIssueId: string): Promise<string> {
  const existingIssues = await graphql<{ issues: { nodes: Array<{ id: string }> } }>(
    `query ObserverRelationCandidates($ids: [ID!]!) {
      issues(filter: { id: { in: $ids } }, first: 2) { nodes { id } }
    }`,
    { ids: [issueId, relatedIssueId] }
  );
  if (new Set(existingIssues.issues.nodes.map((issue) => issue.id)).size !== 2) return '';
  const data = await graphql<{
    issueRelationCreate: { success: boolean; issueRelation: { id: string } | null };
  }>(
    `mutation CreateObserverRelatedIssue($input: IssueRelationCreateInput!) {
      issueRelationCreate(input: $input) { success issueRelation { id } }
    }`,
    { input: { issueId, relatedIssueId, type: 'related' } }
  );
  if (!data.issueRelationCreate.success || !data.issueRelationCreate.issueRelation?.id) {
    throw new Error('Linear não confirmou a relação entre as demandas');
  }
  return data.issueRelationCreate.issueRelation.id;
}
