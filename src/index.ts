#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import * as cheerio from "cheerio";

const SearchSchema = z.object({
  query: z.string().min(1),
  count: z.number().min(1).max(20).default(10),
});

const SearchAndCrawlSchema = z.object({
  query: z.string().min(1),
  count: z.number().min(1).max(10).default(5),
  maxContentLength: z.number().min(500).max(10000).default(3000),
});

const ResearchSchema = z.object({
  question: z.string().min(1),
  count: z.number().min(1).max(10).default(5),
  maxContentLength: z.number().min(500).max(10000).default(3000),
});

interface SearchResult {
  title: string;
  url: string;
  description: string;
}

interface CrawledResult extends SearchResult {
  content: string;
  error?: string;
}

interface RankedResult extends CrawledResult {
  score: number;
  scoreBreakdown: {
    keywordMatch: number;
    contentQuality: number;
    sourceAuthority: number;
    relevance: number;
  };
}

// High authority domains for source scoring
const AUTHORITY_DOMAINS: Record<string, number> = {
  "wikipedia.org": 10,
  "reuters.com": 9,
  "bbc.com": 9,
  "bbc.co.uk": 9,
  "apnews.com": 9,
  "ap.org": 9,
  "nytimes.com": 8,
  "wsj.com": 8,
  "theguardian.com": 8,
  "washingtonpost.com": 8,
  "forbes.com": 7,
  "bloomberg.com": 8,
  "nature.com": 10,
  "science.org": 10,
  "arxiv.org": 9,
  "pubmed.ncbi.nlm.nih.gov": 10,
  "nih.gov": 9,
  gov: 8,
  edu: 7,
  "mit.edu": 9,
  "stanford.edu": 9,
  "harvard.edu": 9,
  "techcrunch.com": 6,
  "theverge.com": 6,
  "wired.com": 6,
  "arstechnica.com": 6,
  "medium.com": 4,
  "reddit.com": 3,
  "quora.com": 3,
};

function getDomainAuthority(url: string): number {
  try {
    const hostname = new URL(url).hostname;
    for (const [domain, score] of Object.entries(AUTHORITY_DOMAINS)) {
      if (hostname.includes(domain) || domain.includes(hostname)) {
        return score;
      }
    }
    // Check for .gov and .edu TLDs
    if (hostname.endsWith(".gov")) return 8;
    if (hostname.endsWith(".edu")) return 7;
    return 3; // Default score for unknown domains
  } catch {
    return 1;
  }
}

function extractKeywords(text: string): Set<string> {
  const stopWords = new Set([
    "the",
    "a",
    "an",
    "and",
    "or",
    "but",
    "in",
    "on",
    "at",
    "to",
    "for",
    "of",
    "with",
    "by",
    "from",
    "as",
    "is",
    "was",
    "are",
    "were",
    "been",
    "be",
    "have",
    "has",
    "had",
    "do",
    "does",
    "did",
    "will",
    "would",
    "could",
    "should",
    "may",
    "might",
    "must",
    "can",
    "this",
    "that",
    "these",
    "those",
    "i",
    "you",
    "he",
    "she",
    "it",
    "we",
    "they",
    "what",
    "which",
    "who",
    "when",
    "where",
    "why",
    "how",
    "all",
    "each",
    "every",
    "both",
    "few",
    "more",
    "most",
    "other",
    "some",
    "such",
    "no",
    "not",
    "only",
    "same",
    "so",
    "than",
    "too",
    "very",
    "just",
    "also",
    "now",
    "here",
    "there",
  ]);

  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !stopWords.has(w));

  return new Set(words);
}

function calculateKeywordScore(
  question: string,
  title: string,
  description: string,
  content: string,
): number {
  const questionKeywords = extractKeywords(question);
  if (questionKeywords.size === 0) return 0;

  const titleWords = extractKeywords(title);
  const descWords = extractKeywords(description);
  const contentWords = extractKeywords(content);

  let score = 0;

  // Title matches are most important
  for (const kw of questionKeywords) {
    if (titleWords.has(kw)) score += 3;
  }

  // Description matches
  for (const kw of questionKeywords) {
    if (descWords.has(kw)) score += 2;
  }

  // Content matches (weighted by frequency potential)
  for (const kw of questionKeywords) {
    if (contentWords.has(kw)) score += 1;
  }

  // Normalize by question keywords
  return Math.min((score / (questionKeywords.size * 2)) * 10, 10);
}

function calculateContentQualityScore(content: string): number {
  if (
    !content ||
    content.startsWith("Error:") ||
    content.startsWith("Failed to fetch")
  ) {
    return 0;
  }

  let score = 5; // Base score

  // Length bonus
  if (content.length > 500) score += 1;
  if (content.length > 1000) score += 1;
  if (content.length > 2000) score += 1;

  // Penalize cookie walls and paywalls
  if (content.toLowerCase().includes("cookie") && content.length < 500)
    score -= 3;
  if (content.toLowerCase().includes("subscribe") && content.length < 300)
    score -= 2;
  if (content.toLowerCase().includes("paywall")) score -= 2;

  // Bonus for structured content indicators
  if (content.includes("published") || content.includes("updated"))
    score += 0.5;
  if (/\d{4}/.test(content)) score += 0.5; // Contains year

  return Math.max(0, Math.min(10, score));
}

function calculateRelevanceScore(
  question: string,
  result: CrawledResult,
): number {
  const questionLower = question.toLowerCase();
  const titleLower = result.title.toLowerCase();
  const descLower = result.description.toLowerCase();
  const contentLower = result.content.toLowerCase();

  let score = 0;

  // Question type detection
  const isHowTo =
    questionLower.includes("how to") || questionLower.includes("how do");
  const isWhat =
    questionLower.startsWith("what") || questionLower.startsWith("which");
  const isWhy = questionLower.startsWith("why");
  const isComparison =
    questionLower.includes(" vs ") ||
    questionLower.includes(" versus ") ||
    questionLower.includes("difference between");
  const isBest =
    questionLower.includes("best") ||
    questionLower.includes("top") ||
    questionLower.includes("review");

  // Check for answer patterns in content
  if (isHowTo) {
    if (
      contentLower.includes("step") ||
      contentLower.includes("guide") ||
      contentLower.includes("tutorial")
    ) {
      score += 2;
    }
  }

  if (isWhat) {
    if (
      contentLower.includes("is ") ||
      contentLower.includes("are ") ||
      contentLower.includes("definition")
    ) {
      score += 2;
    }
  }

  if (isWhy) {
    if (
      contentLower.includes("because") ||
      contentLower.includes("reason") ||
      contentLower.includes("cause")
    ) {
      score += 2;
    }
  }

  if (isComparison) {
    if (
      contentLower.includes("versus") ||
      contentLower.includes("compared") ||
      contentLower.includes("difference")
    ) {
      score += 2;
    }
  }

  if (isBest) {
    if (
      titleLower.includes("best") ||
      titleLower.includes("top") ||
      titleLower.includes("review")
    ) {
      score += 2;
    }
  }

  // Check if title is a direct match
  const questionWords = questionLower.split(/\s+/).filter((w) => w.length > 3);
  const titleMatchCount = questionWords.filter((w) =>
    titleLower.includes(w),
  ).length;
  score += (titleMatchCount / questionWords.length) * 3;

  return Math.min(10, score);
}

function rankResults(
  question: string,
  results: CrawledResult[],
): RankedResult[] {
  const ranked = results.map((result) => {
    const keywordScore = calculateKeywordScore(
      question,
      result.title,
      result.description,
      result.content,
    );

    const contentQualityScore = calculateContentQualityScore(result.content);
    const sourceAuthorityScore = getDomainAuthority(result.url);
    const relevanceScore = calculateRelevanceScore(question, result);

    // Weighted total score
    const totalScore =
      keywordScore * 0.3 +
      contentQualityScore * 0.25 +
      sourceAuthorityScore * 0.2 +
      relevanceScore * 0.25;

    return {
      ...result,
      score: Math.round(totalScore * 10) / 10,
      scoreBreakdown: {
        keywordMatch: Math.round(keywordScore * 10) / 10,
        contentQuality: Math.round(contentQualityScore * 10) / 10,
        sourceAuthority: sourceAuthorityScore,
        relevance: Math.round(relevanceScore * 10) / 10,
      },
    };
  });

  // Sort by score descending
  ranked.sort((a, b) => b.score - a.score);

  return ranked;
}

async function searchDuckDuckGo(
  query: string,
  count: number = 10,
): Promise<SearchResult[]> {
  const encodedQuery = encodeURIComponent(query);
  const url = `https://html.duckduckgo.com/html/?q=${encodedQuery}`;

  const response = await fetch(url, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.5",
    },
  });

  if (!response.ok) {
    throw new Error(`DuckDuckGo request failed: ${response.status}`);
  }

  const html = await response.text();
  const $ = cheerio.load(html);
  const results: SearchResult[] = [];

  $(".result__a").each((i, el) => {
    if (results.length >= count) return false;

    const $el = $(el);
    const title = $el.text().trim();
    let href = $el.attr("href") || "";

    const urlMatch = href.match(/uddg=([^&]+)/);
    if (urlMatch) {
      href = decodeURIComponent(urlMatch[1]);
    }

    const $parent = $el.closest(".result");
    const description = $parent.find(".result__snippet").text().trim() || "";

    if (title && href) {
      results.push({ title, url: href, description });
    }
  });

  return results;
}

async function crawlPage(
  url: string,
  maxContentLength: number = 3000,
): Promise<string> {
  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.5",
      },
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      return `Failed to fetch: ${response.status}`;
    }

    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("text/html")) {
      return `Non-HTML content: ${contentType}`;
    }

    const html = await response.text();
    const $ = cheerio.load(html);

    // Remove unwanted elements
    $("script, style, nav, header, footer, aside, iframe, noscript").remove();
    $("[class*='sidebar']").remove();
    $("[class*='menu']").remove();
    $("[class*='navigation']").remove();
    $("[class*='comment']").remove();
    $("[class*='ad-']").remove();
    $("[id*='sidebar']").remove();
    $("[id*='menu']").remove();

    // Try to find main content
    let content = "";
    const mainSelectors = [
      "article",
      "main",
      '[role="main"]',
      ".post-content",
      ".article-content",
      ".entry-content",
      ".content",
      "#content",
      ".post",
      ".article",
      "body",
    ];

    for (const selector of mainSelectors) {
      const el = $(selector).first();
      if (el.length) {
        content = el.text();
        break;
      }
    }

    if (!content) {
      content = $("body").text() || "";
    }

    // Clean up whitespace
    content = content
      .replace(/\s+/g, " ")
      .replace(/\n\s*\n/g, "\n\n")
      .trim();

    if (content.length > maxContentLength) {
      content = content.substring(0, maxContentLength) + "...";
    }

    return content || "No content extracted";
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

async function searchAndCrawl(
  query: string,
  count: number = 5,
  maxContentLength: number = 3000,
): Promise<CrawledResult[]> {
  const searchResults = await searchDuckDuckGo(query, count);

  // Crawl all URLs in parallel
  const crawlPromises = searchResults.map(async (result) => {
    const content = await crawlPage(result.url, maxContentLength);
    return { ...result, content };
  });

  return Promise.all(crawlPromises);
}

async function research(
  question: string,
  count: number = 5,
  maxContentLength: number = 3000,
): Promise<RankedResult[]> {
  // Use question as search query
  const crawledResults = await searchAndCrawl(
    question,
    count,
    maxContentLength,
  );
  return rankResults(question, crawledResults);
}

const server = new Server(
  { name: "duckduckgo-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "search",
        description:
          "Search the web using DuckDuckGo. No API key required. Returns search results with titles, URLs, and descriptions.",
        inputSchema: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "The search query",
            },
            count: {
              type: "number",
              description: "Number of results to return (default: 10, max: 20)",
              default: 10,
            },
          },
          required: ["query"],
        },
      },
      {
        name: "search_and_crawl",
        description:
          "Search the web using DuckDuckGo, then crawl each result URL in parallel to extract full page content. Returns comprehensive information from each source.",
        inputSchema: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "The search query",
            },
            count: {
              type: "number",
              description: "Number of results to crawl (default: 5, max: 10)",
              default: 5,
            },
            maxContentLength: {
              type: "number",
              description:
                "Max characters per page (default: 3000, max: 10000)",
              default: 3000,
            },
          },
          required: ["query"],
        },
      },
      {
        name: "research",
        description:
          "Ask a research question. Searches the web, crawls results in parallel, then ranks them by relevance to your question using keyword matching, content quality, source authority, and relevance scoring. Best for finding the most relevant answers to specific questions.",
        inputSchema: {
          type: "object",
          properties: {
            question: {
              type: "string",
              description: "The research question to answer",
            },
            count: {
              type: "number",
              description: "Number of sources to analyze (default: 5, max: 10)",
              default: 5,
            },
            maxContentLength: {
              type: "number",
              description:
                "Max characters per page (default: 3000, max: 10000)",
              default: 3000,
            },
          },
          required: ["question"],
        },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const toolName = request.params.name;

  if (toolName === "search") {
    const args = SearchSchema.parse(request.params.arguments);

    try {
      const results = await searchDuckDuckGo(args.query, args.count);

      const formattedResults = results
        .map(
          (r, i) =>
            `[${i + 1}] ${r.title}\n    URL: ${r.url}\n    ${r.description}`,
        )
        .join("\n\n");

      return {
        content: [
          {
            type: "text",
            text: `Search results for "${args.query}":\n\n${formattedResults}`,
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Search failed: ${error instanceof Error ? error.message : String(error)}`,
          },
        ],
        isError: true,
      };
    }
  }

  if (toolName === "search_and_crawl") {
    const args = SearchAndCrawlSchema.parse(request.params.arguments);

    try {
      const results = await searchAndCrawl(
        args.query,
        args.count,
        args.maxContentLength,
      );

      const formattedResults = results
        .map((r, i) => {
          const header = `[${i + 1}] ${r.title}\n    URL: ${r.url}\n    ${r.description ? `Summary: ${r.description}\n` : ""}`;
          const content = `    --- Content ---\n    ${r.content}`;
          return `${header}${content}`;
        })
        .join("\n\n");

      return {
        content: [
          {
            type: "text",
            text: `Search & Crawl results for "${args.query}":\n\n${formattedResults}`,
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Search & crawl failed: ${error instanceof Error ? error.message : String(error)}`,
          },
        ],
        isError: true,
      };
    }
  }

  if (toolName === "research") {
    const args = ResearchSchema.parse(request.params.arguments);

    try {
      const results = await research(
        args.question,
        args.count,
        args.maxContentLength,
      );

      const formattedResults = results
        .map((r, i) => {
          const scoreBreakdown = `Score: ${r.score}/10 (Keywords: ${r.scoreBreakdown.keywordMatch} | Quality: ${r.scoreBreakdown.contentQuality} | Authority: ${r.scoreBreakdown.sourceAuthority} | Relevance: ${r.scoreBreakdown.relevance})`;
          const header = `[${i + 1}] ${r.title}\n    URL: ${r.url}\n    ${scoreBreakdown}\n    ${r.description ? `Summary: ${r.description}\n` : ""}`;
          const content = `    --- Content ---\n    ${r.content}`;
          return `${header}${content}`;
        })
        .join("\n\n");

      return {
        content: [
          {
            type: "text",
            text: `Research results for: "${args.question}"\n\nResults ranked by relevance (best first):\n\n${formattedResults}`,
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Research failed: ${error instanceof Error ? error.message : String(error)}`,
          },
        ],
        isError: true,
      };
    }
  }

  throw new Error(`Unknown tool: ${toolName}`);
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch(console.error);
