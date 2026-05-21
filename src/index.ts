#!/usr/bin/env node
/**
 * RarasNet MCP Server (stdio transport)
 *
 * Exposes the RarasNet Brazilian Rare Disease Knowledge Graph to any
 * Model Context Protocol client (Claude Desktop, Claude Code, Cursor,
 * VS Code, Continue, etc.) via stdio.
 *
 * Install:
 *   npx @raras/mcp-server
 *
 * Configure in claude_desktop_config.json:
 *   {
 *     "mcpServers": {
 *       "rarasnet": {
 *         "command": "npx",
 *         "args": ["-y", "@raras/mcp-server"],
 *         "env": {
 *           "NEO4J_URI": "neo4j+s://your-instance.databases.neo4j.io",
 *           "NEO4J_USER": "neo4j",
 *           "NEO4J_PASSWORD": "your-password"
 *         }
 *       }
 *     }
 *   }
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { closeDriver } from './neo4j.js'
import {
  searchDiseases,            searchDiseasesSchema,
  getDiseaseDetail,          getDiseaseDetailSchema,
  findDiseasesByPhenotypes,  findDiseasesByPhenotypesSchema,
  searchPhenotypes,          searchPhenotypesSchema,
  getSusCoverage,            getSusCoverageSchema,
  findReferenceCenters,      findReferenceCentersSchema,
  findActiveTrials,          findActiveTrialsSchema,
  findSimilarDiseases,       findSimilarDiseasesSchema,
  findCommunities,           findCommunitiesSchema,
  searchPapersSemantic,      searchPapersSemanticSchema,
  findPapersForDisease,      findPapersForDiseaseSchema,
  analyzeClinicalCase,       analyzeClinicalCaseSchema,
  getGraphStats,             getGraphStatsSchema,
} from './tools.js'

// ──────────────────────────────────────────────────────────────────────────────
// Server setup
// ──────────────────────────────────────────────────────────────────────────────

const server = new McpServer({
  name: 'rarasnet',
  version: '0.1.0',
}, {
  capabilities: {
    tools: {},
  },
  instructions: [
    'RarasNet MCP — Brazilian Rare Disease Knowledge Graph.',
    '',
    '10.468 doenças raras × Orphanet, HPO, OMIM, MONDO, ClinVar, PubMed,',
    'ClinicalTrials.gov, DATASUS, PCDT, SIGTAP, CEAF, PNTN, FEBRARARAS.',
    '',
    'Usage guidelines:',
    '- Outputs are in Portuguese (PT-BR) by default.',
    '- Always include Orphanet/MONDO/HPO codes in answers for traceability.',
    '- For symptom-based diagnosis hints, use find_diseases_by_phenotypes.',
    '- For SUS-specific questions (PCDT, CEAF meds, triagem neonatal), use get_sus_coverage.',
    '- For geographic questions (onde tratar?), use find_reference_centers.',
    '- NEVER provide medical diagnosis. Always suggest consulting a doctor.',
    '- Link users to https://raras.org/doenca/{orphaCode} for full details.',
  ].join('\n'),
})

// ──────────────────────────────────────────────────────────────────────────────
// Register all 10 tools
// ──────────────────────────────────────────────────────────────────────────────

server.registerTool(
  'search_diseases',
  {
    title: 'Buscar doenças raras',
    description: 'Full-text search em 10.468 doenças raras (PT-BR e EN). Suporta filtros por cobertura SUS e ensaios clínicos ativos.',
    inputSchema: searchDiseasesSchema,
  },
  searchDiseases,
)

server.registerTool(
  'get_disease_detail',
  {
    title: 'Detalhes de doença rara',
    description: 'Retorna informações completas sobre uma doença: fenótipos HPO, genes, cobertura SUS (PCDT/CEAF/SIGTAP), ensaios clínicos, descrição clínica em PT.',
    inputSchema: getDiseaseDetailSchema,
  },
  getDiseaseDetail,
)

server.registerTool(
  'find_diseases_by_phenotypes',
  {
    title: 'Buscar doenças por fenótipos',
    description: 'Dado um conjunto de IDs HPO (sintomas), retorna doenças ranqueadas por número de fenótipos correspondentes. Use para sugestões de diagnóstico diferencial.',
    inputSchema: findDiseasesByPhenotypesSchema,
  },
  findDiseasesByPhenotypes,
)

server.registerTool(
  'search_phenotypes',
  {
    title: 'Buscar fenótipos HPO',
    description: 'Lookup da Human Phenotype Ontology em português ou inglês. Retorna IDs HP: que podem ser usados com find_diseases_by_phenotypes.',
    inputSchema: searchPhenotypesSchema,
  },
  searchPhenotypes,
)

server.registerTool(
  'get_sus_coverage',
  {
    title: 'Cobertura SUS para doença',
    description: 'Retorna dados do SUS para uma doença: medicamentos CEAF, procedimentos SIGTAP, triagem neonatal PNTN, nível de integração.',
    inputSchema: getSusCoverageSchema,
  },
  getSusCoverage,
)

server.registerTool(
  'find_reference_centers',
  {
    title: 'Encontrar centros de referência',
    description: 'Busca centros de referência (hospitais, clínicas especializadas) por doença e/ou UF. Inclui códigos CNES para integração com DATASUS.',
    inputSchema: findReferenceCentersSchema,
  },
  findReferenceCenters,
)

server.registerTool(
  'find_active_trials',
  {
    title: 'Ensaios clínicos ativos',
    description: 'Retorna ensaios clínicos em recrutamento para uma doença, opcionalmente filtrados por sites no Brasil.',
    inputSchema: findActiveTrialsSchema,
  },
  findActiveTrials,
)

server.registerTool(
  'find_similar_diseases',
  {
    title: 'Doenças similares',
    description: 'Vector similarity (PhenoGnet + BioLORD embeddings) para encontrar doenças semanticamente similares. Inclui contagem de fenótipos em comum.',
    inputSchema: findSimilarDiseasesSchema,
  },
  findSimilarDiseases,
)

server.registerTool(
  'find_communities',
  {
    title: 'Comunidades de pacientes',
    description: 'Comunidades de apoio e associações de pacientes ligadas a uma doença (rede FEBRARARAS).',
    inputSchema: findCommunitiesSchema,
  },
  findCommunities,
)

server.registerTool(
  'search_papers_semantic',
  {
    title: 'Busca semântica de literatura',
    description: 'Busca semântica em 424k papers PubMed usando embeddings (Gemini). Aceita PT ou EN. Ideal para caso clínico ou pergunta de pesquisa.',
    inputSchema: searchPapersSemanticSchema,
  },
  searchPapersSemantic,
)

server.registerTool(
  'find_papers_for_disease',
  {
    title: 'Papers por doença',
    description: 'Papers relacionados a uma doença via similaridade semântica. Usa edges pré-computadas (:SEMANTIC_MATCH) quando disponíveis, senão faz busca vetorial ao vivo.',
    inputSchema: findPapersForDiseaseSchema,
  },
  findPapersForDisease,
)

server.registerTool(
  'analyze_clinical_case',
  {
    title: 'Análise semântica de caso clínico',
    description: 'Dado um caso clínico em texto, retorna em uma única chamada: (1) top doenças candidatas e (2) literatura científica relevante. Informativo, não diagnóstico.',
    inputSchema: analyzeClinicalCaseSchema,
  },
  analyzeClinicalCase,
)

server.registerTool(
  'get_graph_stats',
  {
    title: 'Estatísticas do grafo',
    description: 'Retorna contagens e métricas do knowledge graph: #doenças, #fenótipos, #genes, cobertura SUS, etc.',
    inputSchema: getGraphStatsSchema,
  },
  getGraphStats,
)

// ──────────────────────────────────────────────────────────────────────────────
// Main
// ──────────────────────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport()
  await server.connect(transport)
  // Log to stderr so it doesn't interfere with the stdio protocol
  console.error('[rarasnet-mcp] Server running on stdio — 13 tools registered')
}

// Graceful shutdown
process.on('SIGINT', async () => {
  await closeDriver()
  process.exit(0)
})
process.on('SIGTERM', async () => {
  await closeDriver()
  process.exit(0)
})

main().catch(err => {
  console.error('[rarasnet-mcp] Fatal error:', err)
  process.exit(1)
})
