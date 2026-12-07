import type { Operation } from "./spec.js"

const K1 = 1.2
// BM25F field weights and length normalizations: name, summary and description
// keep standard length normalization so concise titles win; keywords use a low b
// and weight so large parameter/body schemas never bury strong name matches.
const FIELDS = [
  { key: "name", weight: 3, b: 0.75 },
  { key: "summary", weight: 2, b: 0.75 },
  { key: "description", weight: 1, b: 0.75 },
  { key: "keywords", weight: 0.25, b: 0.2 }
] as const

type FieldKey = (typeof FIELDS)[number]["key"]

const STOPWORDS = new Set([
  "a", "an", "and", "all", "any", "by", "for", "from", "i", "in", "is", "it", "its",
  "me", "my", "of", "on", "or", "our", "show", "the", "this", "to", "with", "your"
])

/**
 * Splits camelCase and anything but letters and digits, lower-cases, drops
 * stopwords, and strips a plural `s`.
 */
export function tokenize(text: string): string[] {
  const tokens: string[] = []
  for (const word of text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/)) {
    if (!word || STOPWORDS.has(word)) continue
    tokens.push(word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word)
  }
  return tokens
}

interface FieldStats {
  counts: Map<string, number>
  length: number
}

interface Doc {
  operation: Operation
  fields: Record<FieldKey, FieldStats>
  terms: Set<string>
}

/** An operation and the other text it is found by: parameters, enum values, path and tags. */
export interface Searchable {
  operation: Operation
  keywords: string
}

/** BM25F over operation names, summaries, descriptions and keywords. */
export class SearchIndex {
  private readonly docs: Doc[]
  private readonly docFreq = new Map<string, number>()
  private readonly avgLengths: Record<FieldKey, number>

  constructor(entries: Searchable[]) {
    this.docs = entries.map(({ operation, keywords }) => {
      const fields: Record<FieldKey, FieldStats> = {
        name: countTokens(tokenize(operation.name)),
        summary: countTokens(tokenize(operation.summary ?? "")),
        description: countTokens(tokenize(operation.description ?? "")),
        keywords: countTokens(tokenize(keywords))
      }
      const terms = new Set<string>()
      for (const { key } of FIELDS) {
        for (const t of fields[key].counts.keys()) terms.add(t)
      }
      for (const t of terms) this.docFreq.set(t, (this.docFreq.get(t) ?? 0) + 1)
      return { operation, fields, terms }
    })
    this.avgLengths = Object.fromEntries(
      FIELDS.map(({ key }) => {
        let total = 0
        let nonEmpty = 0
        for (const d of this.docs) {
          const len = d.fields[key].length
          if (len > 0) {
            total += len
            nonEmpty++
          }
        }
        return [key, nonEmpty > 0 ? total / nonEmpty : 1]
      })
    ) as Record<FieldKey, number>
  }

  search(query: string, limit: number): Operation[] {
    const exact = this.docs.find((d) => d.operation.name === query.trim())
    const terms = [...new Set(tokenize(query))]
    const n = this.docs.length
    const scored: { operation: Operation; score: number }[] = []
    for (const doc of this.docs) {
      if (doc === exact) continue
      let score = 0
      for (const term of terms) {
        if (!doc.terms.has(term)) continue
        let tf = 0
        for (const { key, weight, b } of FIELDS) {
          const field = doc.fields[key]
          const count = field.counts.get(term)
          if (!count) continue
          tf += (weight * count) / (1 - b + (b * field.length) / this.avgLengths[key])
        }
        const df = this.docFreq.get(term) ?? 0
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5))
        score += (idf * tf * (K1 + 1)) / (tf + K1)
      }
      if (score > 0) scored.push({ operation: doc.operation, score })
    }
    scored.sort((a, b) => b.score - a.score || a.operation.name.localeCompare(b.operation.name))
    const ranked = scored.map((s) => s.operation)
    return (exact ? [exact.operation, ...ranked] : ranked).slice(0, limit)
  }
}

function countTokens(tokens: string[]): FieldStats {
  const counts = new Map<string, number>()
  for (const t of tokens) counts.set(t, (counts.get(t) ?? 0) + 1)
  return { counts, length: tokens.length }
}
