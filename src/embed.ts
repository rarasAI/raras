/**
 * Embedding helper for MCP server.
 *
 * Resolution chain (first that works wins):
 *   1. Vertex AI via GCE/Cloud Run metadata server  — zero-config in Cloud Run
 *   2. Vertex AI via `gcloud` CLI                    — local dev
 *   3. AI Studio via GEMINI_API_KEY                  — portable fallback
 *
 * Env vars:
 *   GCP_PROJECT_ID   — GCP project for Vertex
 *   GCP_LOCATION     — Vertex region (default: us-central1)
 *   GEMINI_API_KEY   — fallback for AI Studio
 */

const EMBED_MODEL = 'gemini-embedding-001'
const EMBED_DIMS  = 3072
const TASK_TYPE   = 'SEMANTIC_SIMILARITY'
const MAX_CHARS   = 3000

let _cachedToken: string | null = null
let _tokenExpiresAt = 0

async function getGoogleToken(): Promise<string | null> {
  const now = Date.now()
  if (_cachedToken && now < _tokenExpiresAt - 60_000) return _cachedToken

  // 1) Cloud Run / GCE metadata server
  try {
    const res = await fetch(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
      {
        headers: { 'Metadata-Flavor': 'Google' },
        signal: AbortSignal.timeout(2000),
      },
    )
    if (res.ok) {
      const data = await res.json() as { access_token: string; expires_in: number }
      _cachedToken = data.access_token
      _tokenExpiresAt = now + (data.expires_in * 1000)
      return _cachedToken
    }
  } catch { /* not on GCE */ }

  // 2) gcloud CLI
  try {
    const { execSync } = await import('child_process')
    _cachedToken = execSync('gcloud auth application-default print-access-token', {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim()
    _tokenExpiresAt = now + 50 * 60 * 1000
    return _cachedToken
  } catch { /* gcloud not available */ }

  return null
}

export async function embedText(text: string): Promise<number[] | null> {
  const truncated = text.substring(0, MAX_CHARS)
  const project  = process.env.GCP_PROJECT_ID
  const location = process.env.GCP_LOCATION || 'us-central1'
  const apiKey   = process.env.GEMINI_API_KEY

  // Try Vertex first (bypasses AI Studio billing cap)
  if (project) {
    const token = await getGoogleToken()
    if (token) {
      const url = `https://${location}-aiplatform.googleapis.com/v1/projects/${project}/locations/${location}/publishers/google/models/${EMBED_MODEL}:predict`
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            instances: [{ content: truncated, task_type: TASK_TYPE }],
          }),
          signal: AbortSignal.timeout(30_000),
        })
        if (res.ok) {
          const data = await res.json() as { predictions?: Array<{ embeddings?: { values?: number[] } }> }
          const values = data.predictions?.[0]?.embeddings?.values
          if (values && values.length === EMBED_DIMS) return values
        }
      } catch { /* fall through to AI Studio */ }
    }
  }

  // Fallback: AI Studio
  if (apiKey) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${EMBED_MODEL}:embedContent?key=${apiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: `models/${EMBED_MODEL}`,
            content: { parts: [{ text: truncated }] },
            taskType: TASK_TYPE,
          }),
          signal: AbortSignal.timeout(30_000),
        },
      )
      if (res.ok) {
        const data = await res.json() as { embedding?: { values?: number[] } }
        return data.embedding?.values ?? null
      }
    } catch { /* both failed */ }
  }

  return null
}

export const EMBEDDING_DIMS = EMBED_DIMS
