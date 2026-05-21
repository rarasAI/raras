/**
 * Neo4j driver singleton for the RarasNet MCP server.
 *
 * Reads credentials from env vars:
 *   NEO4J_URI           — bolt://host:7687 or neo4j+s://host
 *   NEO4J_USER          — username (default: neo4j)
 *   NEO4J_PASSWORD      — password (required)
 *   NEO4J_DATABASE      — database name (default: neo4j)
 */

import neo4j, { Driver, Session } from 'neo4j-driver'

let driver: Driver | null = null

export function getDriver(): Driver {
  if (driver) return driver

  const uri = process.env.NEO4J_URI
  const user = process.env.NEO4J_USER || 'neo4j'
  const password = process.env.NEO4J_PASSWORD

  if (!uri || !password) {
    throw new Error(
      '[rarasnet-mcp] NEO4J_URI and NEO4J_PASSWORD env vars are required. ' +
      'See https://github.com/rarasnet/mcp-server#configuration',
    )
  }

  driver = neo4j.driver(uri, neo4j.auth.basic(user, password), {
    maxConnectionLifetime: 30 * 60 * 1000,
    maxConnectionPoolSize: 10,
    connectionAcquisitionTimeout: 10_000,
  })

  return driver
}

export async function runQuery<T = Record<string, unknown>>(
  cypher: string,
  params: Record<string, unknown> = {},
): Promise<T[]> {
  const db = process.env.NEO4J_DATABASE || 'neo4j'
  const session: Session = getDriver().session({ database: db })
  try {
    const result = await session.run(cypher, params)
    return result.records.map(record => {
      const obj: Record<string, unknown> = {}
      for (const key of record.keys) {
        const value = record.get(key as string)
        obj[key as string] = normalizeValue(value)
      }
      return obj as T
    })
  } finally {
    await session.close()
  }
}

function normalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return value
  // Neo4j Integer → number (safe for values < 2^53)
  if (typeof value === 'object' && value !== null && 'toNumber' in value && typeof (value as { toNumber: () => number }).toNumber === 'function') {
    return (value as { toNumber: () => number }).toNumber()
  }
  if (Array.isArray(value)) return value.map(normalizeValue)
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = normalizeValue(v)
    return out
  }
  return value
}

export async function closeDriver(): Promise<void> {
  if (driver) {
    await driver.close()
    driver = null
  }
}
