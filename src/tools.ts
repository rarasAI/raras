/**
 * RarasNet MCP tools — the actual knowledge graph access layer.
 *
 * Each tool maps one or more Cypher queries to a well-defined input schema,
 * and returns a markdown or JSON response that Claude (or any MCP client) can
 * render directly to the user.
 *
 * Design principles:
 *  - All outputs are in Portuguese by default (PT-BR), English on request.
 *  - All outputs include Orphanet/MONDO/HPO cross-references.
 *  - SUS-specific data (PCDT, SIGTAP, CEAF, CNES) is clearly labeled.
 *  - No patient data is ever exposed — only the public disease graph.
 */

import { z } from 'zod'
import { runQuery } from './neo4j.js'
import { embedText } from './embed.js'

// ──────────────────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────────────────

function formatPrevalence(code: string | null): string {
  if (!code) return 'desconhecida'
  const map: Record<string, string> = {
    '>1 / 1000':       'Muito comum (>1 em 1.000)',
    '1-5 / 10 000':    'Comum (1-5 em 10.000)',
    '1-9 / 100 000':   'Rara (1-9 em 100.000)',
    '1-9 / 1 000 000': 'Muito rara (1-9 em 1.000.000)',
    '<1 / 1 000 000':  'Ultra-rara (<1 em 1.000.000)',
    'Unknown':         'desconhecida',
  }
  return map[code] || code
}

function md(s: string): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: s }] }
}

function jsonContent(obj: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] }
}

// ──────────────────────────────────────────────────────────────────────────────
// 1. search_diseases — full-text search with filters
// ──────────────────────────────────────────────────────────────────────────────

export const searchDiseasesSchema = {
  query: z.string().min(2).describe('Termo de busca em português ou inglês (nome da doença, sintoma, gene)'),
  limit: z.number().int().min(1).max(50).default(10).describe('Máximo de resultados (1-50)'),
  filter_has_sus_coverage: z.boolean().optional().describe('Se true, retorna apenas doenças com cobertura SUS (PCDT, SIGTAP ou CEAF)'),
  filter_has_active_trials: z.boolean().optional().describe('Se true, retorna apenas doenças com ensaios clínicos ativos'),
}

export async function searchDiseases(args: {
  query: string
  limit?: number
  filter_has_sus_coverage?: boolean
  filter_has_active_trials?: boolean
}) {
  const limit = args.limit ?? 10
  const conditions: string[] = [
    '(toLower(d.name) CONTAINS toLower($query) OR toLower(d.nameEn) CONTAINS toLower($query))',
  ]
  if (args.filter_has_sus_coverage) {
    conditions.push('(d.susCoverageScore > 0 OR d.ceafMedicationCount > 0 OR d.susProcedureCount > 0)')
  }
  if (args.filter_has_active_trials) {
    conditions.push('d.activeTrialCount > 0')
  }

  const rows = await runQuery<{
    orphaCode: string; name: string; nameEn: string | null; mondoId: string | null
    cid10: string | null; prevalenceClass: string | null
    activeTrialCount: number | null; ceafMedicationCount: number | null
    susProcedureCount: number | null
  }>(
    `MATCH (d:Disease) WHERE ${conditions.join(' AND ')}
     RETURN d.orphaCode AS orphaCode, d.name AS name, d.nameEn AS nameEn,
            d.mondoId AS mondoId, d.cid10 AS cid10, d.prevalenceClass AS prevalenceClass,
            d.activeTrialCount AS activeTrialCount,
            d.ceafMedicationCount AS ceafMedicationCount,
            d.susProcedureCount AS susProcedureCount
     ORDER BY d.name LIMIT toInteger($limit)`,
    { query: args.query, limit },
  )

  if (rows.length === 0) {
    return md(`Nenhuma doença encontrada para "${args.query}".`)
  }

  const lines = rows.map(r => {
    const rarasId = `RARAS:D${r.orphaCode.padStart(5, '0')}`
    const ids = [rarasId, `ORPHA:${r.orphaCode}`, r.mondoId, r.cid10 ? `CID10:${r.cid10}` : null].filter(Boolean).join(' · ')
    const sus = (r.ceafMedicationCount || 0) + (r.susProcedureCount || 0) > 0 ? ' ✅ SUS' : ''
    const trials = (r.activeTrialCount || 0) > 0 ? ` 🧪 ${r.activeTrialCount} trials ativos` : ''
    return `**${r.name}** (${ids})\n  Prevalência: ${formatPrevalence(r.prevalenceClass)}${sus}${trials}\n  https://raras.org/doenca/${r.orphaCode}`
  })

  return md(`Encontrei ${rows.length} doença(s) para "${args.query}":\n\n${lines.join('\n\n')}`)
}

// ──────────────────────────────────────────────────────────────────────────────
// 2. get_disease_detail — deep dive on a single disease
// ──────────────────────────────────────────────────────────────────────────────

export const getDiseaseDetailSchema = {
  orphaCode: z.string().regex(/^\d+$/).describe('Código Orphanet (ex.: "166" para Fibrose Cística)'),
  include_phenotypes: z.boolean().default(true).describe('Incluir lista de fenótipos HPO'),
  include_genes: z.boolean().default(true).describe('Incluir genes associados'),
  include_trials: z.boolean().default(true).describe('Incluir ensaios clínicos'),
  include_sus: z.boolean().default(true).describe('Incluir cobertura SUS'),
}

export async function getDiseaseDetail(args: {
  orphaCode: string
  include_phenotypes?: boolean
  include_genes?: boolean
  include_trials?: boolean
  include_sus?: boolean
}) {
  const rows = await runQuery<{
    name: string; nameEn: string | null; mondoId: string | null; omimId: string | null
    cid10: string | null; prevalenceClass: string | null; inheritance: string[] | null
    ageOfOnset: string[] | null; clinicalDescriptionPt: string | null
    activeTrialCount: number | null; ceafMedicationCount: number | null
    susProcedureCount: number | null; pntnPhase: string | null
    phenotypes: Array<{ hpoId: string; namePt: string; frequency: string }>
    genes: Array<{ symbol: string; hgncId: string | null }>
    susMeds: Array<{ name: string }>
  }>(
    `MATCH (d:Disease {orphaCode: $orphaCode})
     OPTIONAL MATCH (d)-[hp:HAS_PHENOTYPE]->(p:Phenotype)
     WITH d, collect(DISTINCT {hpoId: p.hpoId, namePt: coalesce(p.namePt, p.name), frequency: hp.frequencyText})[0..20] AS phenotypes
     OPTIONAL MATCH (d)-[:ASSOCIATED_WITH]->(g:Gene)
     WITH d, phenotypes, collect(DISTINCT {symbol: g.symbol, hgncId: g.hgncId})[0..10] AS genes
     OPTIONAL MATCH (d)-[:TREATS_VIA_CEAF]->(m:Medication)
     WITH d, phenotypes, genes, collect(DISTINCT {name: m.name})[0..15] AS susMeds
     RETURN d.name AS name, d.nameEn AS nameEn, d.mondoId AS mondoId, d.omimId AS omimId,
            d.cid10 AS cid10, d.prevalenceClass AS prevalenceClass,
            d.inheritance AS inheritance, d.ageOfOnset AS ageOfOnset,
            d.clinicalDescriptionPt AS clinicalDescriptionPt,
            d.activeTrialCount AS activeTrialCount,
            d.ceafMedicationCount AS ceafMedicationCount,
            d.susProcedureCount AS susProcedureCount,
            d.pntnPhase AS pntnPhase,
            phenotypes, genes, susMeds`,
    { orphaCode: args.orphaCode },
  )

  if (rows.length === 0) {
    return md(`Doença ORPHA:${args.orphaCode} não encontrada.`)
  }

  const d = rows[0]
  const sections: string[] = []

  sections.push(`# ${d.name}`)
  if (d.nameEn && d.nameEn !== d.name) sections.push(`*${d.nameEn}*`)

  const rarasId = `RARAS:D${args.orphaCode.padStart(5, '0')}`
  const ids = [rarasId, `ORPHA:${args.orphaCode}`, d.mondoId, d.omimId, d.cid10 ? `CID-10: ${d.cid10}` : null].filter(Boolean).join(' · ')
  sections.push(`**Identificadores:** ${ids}`)

  sections.push(`**Prevalência:** ${formatPrevalence(d.prevalenceClass)}`)
  if (d.inheritance?.length) sections.push(`**Herança:** ${d.inheritance.join(', ')}`)
  if (d.ageOfOnset?.length)   sections.push(`**Início:** ${d.ageOfOnset.join(', ')}`)

  if (d.clinicalDescriptionPt) {
    sections.push(`\n## Descrição clínica\n${d.clinicalDescriptionPt}`)
  }

  if (args.include_phenotypes !== false && d.phenotypes?.length) {
    sections.push(`\n## Fenótipos principais (HPO)`)
    for (const p of d.phenotypes.filter(p => p.hpoId)) {
      sections.push(`- **${p.namePt}** (${p.hpoId})${p.frequency ? ` — ${p.frequency}` : ''}`)
    }
  }

  if (args.include_genes !== false && d.genes?.length) {
    sections.push(`\n## Genes associados`)
    for (const g of d.genes.filter(g => g.symbol)) {
      sections.push(`- **${g.symbol}**${g.hgncId ? ` (HGNC:${g.hgncId})` : ''}`)
    }
  }

  if (args.include_sus !== false) {
    sections.push(`\n## 🇧🇷 Cobertura SUS`)
    sections.push(`- Medicamentos CEAF: ${d.ceafMedicationCount ?? 0}`)
    sections.push(`- Procedimentos SIGTAP: ${d.susProcedureCount ?? 0}`)
    if (d.pntnPhase) sections.push(`- Triagem Neonatal: ${d.pntnPhase}`)
    if (d.susMeds?.length) {
      sections.push(`- **Medicamentos CEAF disponíveis:** ${d.susMeds.map(m => m.name).join(', ')}`)
    }
  }

  if (args.include_trials !== false && (d.activeTrialCount ?? 0) > 0) {
    sections.push(`\n## 🧪 Ensaios clínicos`)
    sections.push(`${d.activeTrialCount} ensaios ativos no ClinicalTrials.gov. Use \`find_active_trials(orphaCode="${args.orphaCode}")\` para detalhes.`)
  }

  sections.push(`\n**Página completa:** https://raras.org/doenca/${args.orphaCode}`)

  return md(sections.join('\n'))
}

// ──────────────────────────────────────────────────────────────────────────────
// 3. find_diseases_by_phenotypes — symptom-based matching
// ──────────────────────────────────────────────────────────────────────────────

export const findDiseasesByPhenotypesSchema = {
  hpo_ids: z.array(z.string().regex(/^HP:\d+$/)).min(1).max(20).describe('Lista de IDs HPO (ex.: ["HP:0001250", "HP:0002205"])'),
  limit: z.number().int().min(1).max(30).default(10),
}

export async function findDiseasesByPhenotypes(args: { hpo_ids: string[]; limit?: number }) {
  const limit = args.limit ?? 10
  const rows = await runQuery<{
    orphaCode: string; name: string; matchCount: number; totalMatched: number
    matchedPhenotypes: string[]
  }>(
    `UNWIND $hpoIds AS hpoId
     MATCH (p:Phenotype {hpoId: hpoId})<-[:HAS_PHENOTYPE]-(d:Disease)
     WITH d, count(DISTINCT p) AS matchCount, collect(DISTINCT coalesce(p.namePt, p.name)) AS matchedPhenotypes
     WHERE matchCount > 0
     RETURN d.orphaCode AS orphaCode, d.name AS name, matchCount,
            size($hpoIds) AS totalMatched, matchedPhenotypes
     ORDER BY matchCount DESC, d.name
     LIMIT toInteger($limit)`,
    { hpoIds: args.hpo_ids, limit },
  )

  if (rows.length === 0) {
    return md(`Nenhuma doença encontrada com os fenótipos ${args.hpo_ids.join(', ')}.`)
  }

  const header = `Doenças ranqueadas por match de fenótipos (${args.hpo_ids.length} buscados):\n`
  const lines = rows.map(r => {
    const pct = Math.round((r.matchCount / args.hpo_ids.length) * 100)
    return `**${r.name}** (ORPHA:${r.orphaCode}) — ${r.matchCount}/${args.hpo_ids.length} matches (${pct}%)\n  Fenótipos: ${r.matchedPhenotypes.slice(0, 5).join(', ')}${r.matchedPhenotypes.length > 5 ? '…' : ''}`
  })

  return md(header + '\n' + lines.join('\n\n'))
}

// ──────────────────────────────────────────────────────────────────────────────
// 4. search_phenotypes — HPO lookup (PT-BR)
// ──────────────────────────────────────────────────────────────────────────────

export const searchPhenotypesSchema = {
  query: z.string().min(2).describe('Termo de busca do fenótipo em português ou inglês'),
  limit: z.number().int().min(1).max(50).default(15),
}

export async function searchPhenotypes(args: { query: string; limit?: number }) {
  const limit = args.limit ?? 15
  const rows = await runQuery<{ hpoId: string; name: string; namePt: string | null }>(
    `MATCH (p:Phenotype)
     WHERE toLower(p.name) CONTAINS toLower($query)
        OR toLower(coalesce(p.namePt, '')) CONTAINS toLower($query)
     RETURN p.hpoId AS hpoId, p.name AS name, p.namePt AS namePt
     ORDER BY p.name LIMIT toInteger($limit)`,
    { query: args.query, limit },
  )

  if (rows.length === 0) return md(`Nenhum fenótipo HPO encontrado para "${args.query}".`)

  const lines = rows.map(r => `- **${r.namePt || r.name}** (${r.hpoId})${r.namePt && r.namePt !== r.name ? ` · *${r.name}*` : ''}`)
  return md(`${rows.length} fenótipo(s) para "${args.query}":\n\n${lines.join('\n')}`)
}

// ──────────────────────────────────────────────────────────────────────────────
// 5. get_sus_coverage — SUS/PCDT/CEAF/SIGTAP lookup for a disease
// ──────────────────────────────────────────────────────────────────────────────

export const getSusCoverageSchema = {
  orphaCode: z.string().regex(/^\d+$/).describe('Código Orphanet'),
}

export async function getSusCoverage(args: { orphaCode: string }) {
  const rows = await runQuery<{
    name: string; ceafMedicationCount: number; susProcedureCount: number
    susHospitalizationCount: number; pntnPhase: string | null; pntnStatus: string | null
    susCoverageScore: number | null; susIntegrationLevel: string | null
    susMeds: Array<{ name: string }>
    susProcs: Array<{ codigo: string; nome: string }>
  }>(
    `MATCH (d:Disease {orphaCode: $orphaCode})
     OPTIONAL MATCH (d)-[:TREATS_VIA_CEAF]->(m:Medication)
     WITH d, collect(DISTINCT {name: m.name})[0..20] AS susMeds
     OPTIONAL MATCH (d)-[:HAS_SUS_PROCEDURE]->(proc:ProcedimentoSus)
     WITH d, susMeds, collect(DISTINCT {codigo: proc.codigo, nome: proc.nome})[0..15] AS susProcs
     RETURN d.name AS name, d.ceafMedicationCount AS ceafMedicationCount,
            d.susProcedureCount AS susProcedureCount,
            d.susHospitalizationCount AS susHospitalizationCount,
            d.pntnPhase AS pntnPhase, d.pntnStatus AS pntnStatus,
            d.susCoverageScore AS susCoverageScore,
            d.susIntegrationLevel AS susIntegrationLevel,
            susMeds, susProcs`,
    { orphaCode: args.orphaCode },
  )

  if (rows.length === 0) return md(`Doença ORPHA:${args.orphaCode} não encontrada.`)
  const d = rows[0]

  const sections: string[] = []
  sections.push(`# 🇧🇷 Cobertura SUS — ${d.name}`)
  sections.push(`**Nível de integração:** ${d.susIntegrationLevel || 'Não classificado'}`)
  sections.push(`**Score de cobertura:** ${d.susCoverageScore?.toFixed(2) ?? 'n/a'}\n`)

  sections.push(`## Resumo quantitativo`)
  sections.push(`- Medicamentos CEAF: **${d.ceafMedicationCount ?? 0}**`)
  sections.push(`- Procedimentos SIGTAP: **${d.susProcedureCount ?? 0}**`)
  sections.push(`- Internações SIH registradas: **${d.susHospitalizationCount ?? 0}**`)
  if (d.pntnPhase) {
    sections.push(`- Triagem Neonatal (PNTN): **${d.pntnPhase}** ${d.pntnStatus ? `— ${d.pntnStatus}` : ''}`)
  }

  if (d.susMeds?.length) {
    sections.push(`\n## Medicamentos CEAF\n${d.susMeds.map(m => `- ${m.name}`).join('\n')}`)
  }

  if (d.susProcs?.length) {
    sections.push(`\n## Procedimentos SIGTAP\n${d.susProcs.map(p => `- \`${p.codigo}\` — ${p.nome}`).join('\n')}`)
  }

  sections.push(`\n> Dados do DATASUS, PCDT e CEAF. Última atualização via pipeline RarasNet.`)
  return md(sections.join('\n'))
}

// ──────────────────────────────────────────────────────────────────────────────
// 6. find_reference_centers — specialty treatment centers by state
// ──────────────────────────────────────────────────────────────────────────────

export const findReferenceCentersSchema = {
  orphaCode: z.string().regex(/^\d+$/).optional().describe('Código Orphanet (opcional — se omitido, retorna todos)'),
  state: z.string().length(2).optional().describe('UF de 2 letras (ex.: "SP", "RJ")'),
  limit: z.number().int().min(1).max(50).default(20),
}

export async function findReferenceCenters(args: { orphaCode?: string; state?: string; limit?: number }) {
  const limit = args.limit ?? 20
  const conditions: string[] = []
  const params: Record<string, unknown> = { limit }

  let match = 'MATCH (c:ReferenceCenter)'
  if (args.orphaCode) {
    match = 'MATCH (d:Disease {orphaCode: $orphaCode})<-[:TREATS]-(c:ReferenceCenter)'
    params.orphaCode = args.orphaCode
  }
  if (args.state) {
    conditions.push('(c.state = $state OR c.uf = $state)')
    params.state = args.state.toUpperCase()
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  const rows = await runQuery<{
    name: string; cnes: string | null; city: string | null; state: string | null
    specialties: string[] | null
  }>(
    `${match} ${whereClause}
     RETURN c.name AS name, c.cnes AS cnes, c.city AS city, c.state AS state, c.specialties AS specialties
     ORDER BY c.state, c.name LIMIT toInteger($limit)`,
    params,
  )

  if (rows.length === 0) return md('Nenhum centro de referência encontrado com esses critérios.')

  const byState = new Map<string, typeof rows>()
  for (const r of rows) {
    const st = r.state || 'Sem UF'
    if (!byState.has(st)) byState.set(st, [])
    byState.get(st)!.push(r)
  }

  const sections: string[] = [`# Centros de referência (${rows.length})\n`]
  for (const [state, centers] of byState) {
    sections.push(`## ${state}`)
    for (const c of centers) {
      sections.push(`- **${c.name}**${c.city ? ` — ${c.city}` : ''}${c.cnes ? ` · CNES:${c.cnes}` : ''}`)
    }
  }

  return md(sections.join('\n'))
}

// ──────────────────────────────────────────────────────────────────────────────
// 7. find_active_trials — clinical trials (with Brazil filter)
// ──────────────────────────────────────────────────────────────────────────────

export const findActiveTrialsSchema = {
  orphaCode: z.string().regex(/^\d+$/).describe('Código Orphanet'),
  in_brazil_only: z.boolean().default(false).describe('Se true, apenas trials com sites no Brasil'),
  limit: z.number().int().min(1).max(30).default(15),
}

export async function findActiveTrials(args: { orphaCode: string; in_brazil_only?: boolean; limit?: number }) {
  const limit = args.limit ?? 15
  const brCondition = args.in_brazil_only ? 'AND t.hasBrazil = true' : ''

  const rows = await runQuery<{
    nctId: string; title: string; phase: string | null; status: string | null
    hasBrazil: boolean | null; enrollment: number | null
  }>(
    `MATCH (d:Disease {orphaCode: $orphaCode})-[:AGENT_FOUND]->(t:AgentTrial)
     WHERE t.status IN ['Recruiting', 'Active, not recruiting', 'Enrolling by invitation'] ${brCondition}
     RETURN t.nctId AS nctId, t.title AS title, t.phase AS phase, t.status AS status,
            t.hasBrazil AS hasBrazil, t.enrollment AS enrollment
     ORDER BY t.status, t.nctId LIMIT toInteger($limit)`,
    { orphaCode: args.orphaCode, limit },
  )

  if (rows.length === 0) {
    return md(`Nenhum ensaio clínico ativo${args.in_brazil_only ? ' no Brasil' : ''} para ORPHA:${args.orphaCode}.`)
  }

  const lines = rows.map(r => {
    const br = r.hasBrazil ? ' 🇧🇷' : ''
    return `- **[${r.nctId}](https://clinicaltrials.gov/study/${r.nctId})** — ${r.title}\n  ${r.phase || 'Fase n/a'} · ${r.status || 'status n/a'}${br}${r.enrollment ? ` · n=${r.enrollment}` : ''}`
  })

  return md(`${rows.length} ensaio(s) clínico(s) ativo(s)${args.in_brazil_only ? ' no Brasil' : ''} para ORPHA:${args.orphaCode}:\n\n${lines.join('\n\n')}`)
}

// ──────────────────────────────────────────────────────────────────────────────
// 8. find_similar_diseases — vector similarity
// ──────────────────────────────────────────────────────────────────────────────

export const findSimilarDiseasesSchema = {
  orphaCode: z.string().regex(/^\d+$/).describe('Código Orphanet da doença de referência'),
  limit: z.number().int().min(1).max(20).default(10),
}

export async function findSimilarDiseases(args: { orphaCode: string; limit?: number }) {
  const limit = args.limit ?? 10
  const rows = await runQuery<{
    orphaCode: string; name: string; score: number; sharedPhenotypes: number
  }>(
    `MATCH (d:Disease {orphaCode: $orphaCode})
     WHERE d.embedding IS NOT NULL
     CALL db.index.vector.queryNodes('disease_embedding', toInteger($limit) + 1, d.embedding)
     YIELD node AS similar, score
     WHERE similar.orphaCode <> $orphaCode
     OPTIONAL MATCH (d)-[:HAS_PHENOTYPE]->(shared:Phenotype)<-[:HAS_PHENOTYPE]-(similar)
     WITH similar, score, count(DISTINCT shared) AS sharedPhenotypes
     RETURN similar.orphaCode AS orphaCode, similar.name AS name, score, sharedPhenotypes
     ORDER BY score DESC LIMIT toInteger($limit)`,
    { orphaCode: args.orphaCode, limit },
  )

  if (rows.length === 0) {
    return md(`Nenhuma doença similar encontrada para ORPHA:${args.orphaCode} (embeddings podem estar ausentes).`)
  }

  const lines = rows.map(r => `- **${r.name}** (ORPHA:${r.orphaCode}) — similaridade ${r.score.toFixed(3)}, ${r.sharedPhenotypes} fenótipos em comum`)
  return md(`Doenças similares a ORPHA:${args.orphaCode}:\n\n${lines.join('\n')}`)
}

// ──────────────────────────────────────────────────────────────────────────────
// 9. find_communities — patient support communities (FEBRARARAS network)
// ──────────────────────────────────────────────────────────────────────────────

export const findCommunitiesSchema = {
  orphaCode: z.string().regex(/^\d+$/).describe('Código Orphanet'),
  limit: z.number().int().min(1).max(30).default(10),
}

export async function findCommunities(args: { orphaCode: string; limit?: number }) {
  const limit = args.limit ?? 10
  const rows = await runQuery<{
    name: string; slug: string; memberCount: number; city: string | null
  }>(
    `MATCH (c:Community)-[:RELATED_TO]->(d:Disease {orphaCode: $orphaCode})
     WHERE c.visibility = 'public'
     RETURN c.name AS name, c.slug AS slug, c.memberCount AS memberCount, c.city AS city
     ORDER BY c.memberCount DESC LIMIT toInteger($limit)`,
    { orphaCode: args.orphaCode, limit },
  )

  if (rows.length === 0) {
    return md(`Nenhuma comunidade pública encontrada para ORPHA:${args.orphaCode}.`)
  }

  const lines = rows.map(r => `- **${r.name}** (${r.memberCount} membros${r.city ? `, ${r.city}` : ''})\n  https://raras.org/comunidade/${r.slug}`)
  return md(`Comunidades de apoio para ORPHA:${args.orphaCode}:\n\n${lines.join('\n\n')}`)
}

// ──────────────────────────────────────────────────────────────────────────────
// 10. search_papers_semantic — semantic literature search over 424k PubMed papers
// ──────────────────────────────────────────────────────────────────────────────

export const searchPapersSemanticSchema = {
  query: z.string().min(3).describe('Texto de busca (caso clínico, pergunta, conjunto de sintomas) — PT ou EN'),
  limit: z.number().int().min(1).max(30).default(10),
  min_score: z.number().min(0).max(1).default(0.80).describe('Score mínimo de similaridade cosseno (0-1)'),
}

export async function searchPapersSemantic(args: { query: string; limit?: number; min_score?: number }) {
  const limit = args.limit ?? 10
  const minScore = args.min_score ?? 0.80

  const queryEmb = await embedText(args.query)
  if (!queryEmb) return md('Não foi possível gerar embedding da query (verifique GCP_PROJECT_ID ou GEMINI_API_KEY).')

  const rows = await runQuery<{
    pmid: string; title: string; year: number | null; journal: string | null;
    score: number; doi: string | null
  }>(
    `CALL db.index.vector.queryNodes('pubmed_paper_embedding', toInteger($limit), $q)
     YIELD node, score
     WHERE score >= $minScore
     RETURN node.pmid AS pmid, node.title AS title, node.year AS year,
            node.journal AS journal, node.doi AS doi, score
     ORDER BY score DESC`,
    { q: queryEmb, limit, minScore },
  )

  if (rows.length === 0) return md(`Nenhum paper com score ≥ ${minScore} para: "${args.query}"`)

  const lines = rows.map(r => {
    const url = r.doi ? `https://doi.org/${r.doi}` : `https://pubmed.ncbi.nlm.nih.gov/${r.pmid}/`
    const meta = [r.journal, r.year].filter(Boolean).join(', ')
    return `- **${r.title}**\n  ${meta ? `_${meta}_ — ` : ''}sim ${r.score.toFixed(3)}\n  ${url}`
  })
  return md(`Papers semanticamente similares a "${args.query}":\n\n${lines.join('\n\n')}`)
}

// ──────────────────────────────────────────────────────────────────────────────
// 11. find_papers_for_disease — papers relacionados a uma doença via embedding
// ──────────────────────────────────────────────────────────────────────────────

export const findPapersForDiseaseSchema = {
  orphaCode: z.string().regex(/^\d+$/).describe('Código Orphanet'),
  limit: z.number().int().min(1).max(30).default(10),
  min_score: z.number().min(0).max(1).default(0.80),
}

export async function findPapersForDisease(args: { orphaCode: string; limit?: number; min_score?: number }) {
  const limit = args.limit ?? 10
  const minScore = args.min_score ?? 0.80

  // Prefer pre-computed :SEMANTIC_MATCH edges (fast). Fall back to live vector search.
  const viaEdges = await runQuery<{
    pmid: string; title: string; year: number | null; score: number; doi: string | null; journal: string | null
  }>(
    `MATCH (d:Disease {orphaCode: $code})-[r:SEMANTIC_MATCH]->(p:Paper)
     WHERE r.score >= $minScore
     RETURN p.pmid AS pmid, p.title AS title, p.year AS year, p.doi AS doi,
            p.journal AS journal, r.score AS score
     ORDER BY r.score DESC LIMIT toInteger($limit)`,
    { code: args.orphaCode, limit, minScore },
  )

  let rows = viaEdges
  if (rows.length === 0) {
    // Fallback: live vector search via text_embedding
    rows = await runQuery<typeof viaEdges[number]>(
      `MATCH (d:Disease {orphaCode: $code})
       WHERE d.text_embedding IS NOT NULL
       CALL db.index.vector.queryNodes('pubmed_paper_embedding', toInteger($limit), d.text_embedding)
       YIELD node, score
       WHERE score >= $minScore
       RETURN node.pmid AS pmid, node.title AS title, node.year AS year,
              node.doi AS doi, node.journal AS journal, score
       ORDER BY score DESC`,
      { code: args.orphaCode, limit, minScore },
    )
  }

  if (rows.length === 0) return md(`Nenhum paper relacionado a ORPHA:${args.orphaCode} (score ≥ ${minScore}).`)

  const lines = rows.map(r => {
    const url = r.doi ? `https://doi.org/${r.doi}` : `https://pubmed.ncbi.nlm.nih.gov/${r.pmid}/`
    const meta = [r.journal, r.year].filter(Boolean).join(', ')
    return `- **${r.title}**\n  ${meta ? `_${meta}_ — ` : ''}sim ${r.score.toFixed(3)}\n  ${url}`
  })
  return md(`Papers relacionados a ORPHA:${args.orphaCode}:\n\n${lines.join('\n\n')}`)
}

// ──────────────────────────────────────────────────────────────────────────────
// 12. analyze_clinical_case — caso clínico → papers + doenças em 1 chamada
// ──────────────────────────────────────────────────────────────────────────────

export const analyzeClinicalCaseSchema = {
  case_description: z.string().min(20).describe('Descrição do caso clínico (sintomas, idade, achados laboratoriais) — PT ou EN'),
  papers_limit: z.number().int().min(1).max(20).default(5),
  diseases_limit: z.number().int().min(1).max(20).default(5),
}

export async function analyzeClinicalCase(args: { case_description: string; papers_limit?: number; diseases_limit?: number }) {
  const papersLimit = args.papers_limit ?? 5
  const diseasesLimit = args.diseases_limit ?? 5

  const queryEmb = await embedText(args.case_description)
  if (!queryEmb) return md('Não foi possível gerar embedding do caso clínico.')

  const [papers, diseases] = await Promise.all([
    runQuery<{ pmid: string; title: string; year: number | null; score: number; doi: string | null }>(
      `CALL db.index.vector.queryNodes('pubmed_paper_embedding', toInteger($k), $q)
       YIELD node, score
       RETURN node.pmid AS pmid, node.title AS title, node.year AS year,
              node.doi AS doi, score
       ORDER BY score DESC`,
      { q: queryEmb, k: papersLimit },
    ),
    runQuery<{ orphaCode: string; name: string; score: number }>(
      `CALL db.index.vector.queryNodes('disease_text_embedding', toInteger($k), $q)
       YIELD node, score
       RETURN node.orphaCode AS orphaCode, node.name AS name, score
       ORDER BY score DESC`,
      { q: queryEmb, k: diseasesLimit },
    ),
  ])

  const dLines = diseases.map(d => `- **${d.name}** (ORPHA:${d.orphaCode}) — sim ${d.score.toFixed(3)}\n  https://raras.org/doenca/${d.orphaCode}`)
  const pLines = papers.map(p => {
    const url = p.doi ? `https://doi.org/${p.doi}` : `https://pubmed.ncbi.nlm.nih.gov/${p.pmid}/`
    return `- **${p.title}** (${p.year ?? 's/ano'}) — sim ${p.score.toFixed(3)}\n  ${url}`
  })

  return md(
    `## Análise semântica do caso clínico\n\n` +
    `### Doenças candidatas\n${dLines.join('\n\n') || '(nenhuma)'}\n\n` +
    `### Literatura científica relevante\n${pLines.join('\n\n') || '(nenhuma)'}\n\n` +
    `⚠️ Esta análise é **apenas informativa** — não substitui consulta médica. ` +
    `Para cada hipótese diagnóstica, considere o diferencial completo.`
  )
}

// ──────────────────────────────────────────────────────────────────────────────
// 13. get_graph_stats — dataset metadata
// ──────────────────────────────────────────────────────────────────────────────

export const getGraphStatsSchema = {}

export async function getGraphStats() {
  const rows = await runQuery<{
    diseases: number; phenotypes: number; genes: number; medications: number
    trials: number; papers: number; communities: number; referenceCenters: number
    diseasesWithSusMeds: number; diseasesWithPcdt: number
    diseasesWithActiveTrials: number
  }>(
    `MATCH (d:Disease) WITH count(d) AS diseases
     MATCH (p:Phenotype) WITH diseases, count(p) AS phenotypes
     MATCH (g:Gene) WITH diseases, phenotypes, count(g) AS genes
     OPTIONAL MATCH (m:Medication) WITH diseases, phenotypes, genes, count(m) AS medications
     OPTIONAL MATCH (t:AgentTrial) WITH diseases, phenotypes, genes, medications, count(t) AS trials
     OPTIONAL MATCH (pa:AgentPaper) WITH diseases, phenotypes, genes, medications, trials, count(pa) AS papers
     OPTIONAL MATCH (c:Community) WITH diseases, phenotypes, genes, medications, trials, papers, count(c) AS communities
     OPTIONAL MATCH (rc:ReferenceCenter) WITH diseases, phenotypes, genes, medications, trials, papers, communities, count(rc) AS referenceCenters
     OPTIONAL MATCH (d2:Disease) WHERE d2.ceafMedicationCount > 0
     WITH diseases, phenotypes, genes, medications, trials, papers, communities, referenceCenters, count(d2) AS diseasesWithSusMeds
     OPTIONAL MATCH (d3:Disease) WHERE d3.pntnPhase IS NOT NULL
     WITH diseases, phenotypes, genes, medications, trials, papers, communities, referenceCenters, diseasesWithSusMeds, count(d3) AS diseasesWithPcdt
     OPTIONAL MATCH (d4:Disease) WHERE d4.activeTrialCount > 0
     RETURN diseases, phenotypes, genes, medications, trials, papers, communities, referenceCenters, diseasesWithSusMeds, diseasesWithPcdt, count(d4) AS diseasesWithActiveTrials`,
    {},
  )

  const s = rows[0]
  return md(
    `# 📊 RarasNet Knowledge Graph — Estatísticas\n\n` +
    `## Cobertura ontológica\n` +
    `- **${s.diseases.toLocaleString('pt-BR')}** doenças raras (Orphanet)\n` +
    `- **${s.phenotypes.toLocaleString('pt-BR')}** fenótipos HPO\n` +
    `- **${s.genes.toLocaleString('pt-BR')}** genes associados\n` +
    `- **${s.medications.toLocaleString('pt-BR')}** medicamentos\n\n` +
    `## Evidências\n` +
    `- **${s.trials.toLocaleString('pt-BR')}** ensaios clínicos rastreados\n` +
    `- **${s.papers.toLocaleString('pt-BR')}** papers curados\n\n` +
    `## 🇧🇷 Cobertura Brasil\n` +
    `- **${s.diseasesWithSusMeds.toLocaleString('pt-BR')}** doenças com medicamentos CEAF\n` +
    `- **${s.diseasesWithPcdt.toLocaleString('pt-BR')}** doenças em triagem neonatal (PNTN)\n` +
    `- **${s.diseasesWithActiveTrials.toLocaleString('pt-BR')}** doenças com trials ativos\n` +
    `- **${s.referenceCenters.toLocaleString('pt-BR')}** centros de referência mapeados\n` +
    `- **${s.communities.toLocaleString('pt-BR')}** comunidades de pacientes linkadas\n\n` +
    `---\n\n` +
    `*Fonte: Orphanet, HPO, MONDO, OMIM, ClinVar, PubMed, ClinicalTrials.gov, DATASUS/SUS, PCDT, FEBRARARAS*\n` +
    `*Licença: [CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/)*\n` +
    `*Federação: SPARQL, Beacon v2, Phenopackets v2, FHIR R4, RDF Linked Data*`,
  )
}
